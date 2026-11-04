/**
 * ============================================================================
 * 出站 Webhook 统一投递 (告警 / 报表)
 * ============================================================================
 * - SSRF 防护: 仅 http/https, 拒绝内网/回环/保留地址, 禁止跟随重定向
 * - HMAC-SHA256 签名: X-BI-Timestamp + X-BI-Signature (`${timestamp}.${body}`)
 *   密钥优先 WEBHOOK_SIGNING_SECRET, 回退 CRYPTO_KEY
 * - 重试: 默认 3 次, 仅网络错误 / 5xx / 429 重试; 4xx 直接失败
 * ============================================================================
 */

import { createHmac } from 'crypto'
import { assertSafeDbHost } from './network-guard'
import logger from './logger'

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_BACKOFF_MS = [500, 1500]

export interface WebhookOptions {
  maxAttempts?: number
  timeoutMs?: number
  backoffMs?: number[]
  /** 附加请求头 (如业务事件类型) */
  headers?: Record<string, string>
  /**
   * 响应体业务校验 (如企业微信/钉钉的 errcode)。
   * 返回 false 视为不可重试失败, 避免把 HTTP 200 的业务错误当成成功。
   */
  validateResponse?: (body: string) => boolean
}

interface WebhookDeliveryError extends Error {
  retryable?: boolean
}

function deliveryError(message: string, retryable: boolean): WebhookDeliveryError {
  const error = new Error(message) as WebhookDeliveryError
  error.retryable = retryable
  return error
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 生成签名; 未配置密钥时返回 null (仍投递, 由接收方决定是否强制校验) */
export function buildWebhookSignature(body: string, timestamp: number): string | null {
  const secret = process.env.WEBHOOK_SIGNING_SECRET || process.env.CRYPTO_KEY
  if (!secret) return null
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

async function postOnce(
  url: string,
  body: string,
  timestamp: number,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
  signed = true,
  validateResponse?: (body: string) => boolean,
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const fetchFn = (globalThis as unknown as { fetch?: typeof fetch }).fetch
    if (typeof fetchFn !== 'function') throw new Error('当前运行时不支持 fetch')

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'BI-Lowcode-Webhook/1.0',
      ...(signed ? { 'X-BI-Timestamp': String(timestamp) } : {}),
      ...extraHeaders,
    }
    const signature = signed ? buildWebhookSignature(body, timestamp) : null
    if (signature) headers['X-BI-Signature'] = signature

    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      redirect: 'error',
    })
    if (!res.ok) {
      // 4xx (除 429) 属于配置/鉴权问题, 重试无意义
      throw deliveryError(`Webhook HTTP ${res.status}`, res.status >= 500 || res.status === 429)
    }
    if (validateResponse) {
      const text = await res.text().catch(() => '')
      if (!validateResponse(text)) {
        throw deliveryError('Webhook 响应体校验失败', false)
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 校验 Webhook 地址 (协议 + SSRF) */
export async function assertSafeWebhookUrl(url: string): Promise<URL> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('webhook 仅支持 http/https')
  }
  await assertSafeDbHost(parsed.hostname)
  return parsed
}

async function deliverWithRetry(
  url: string,
  payload: Record<string, unknown>,
  options: WebhookOptions,
  signed: boolean,
): Promise<boolean> {
  try {
    await assertSafeWebhookUrl(url)
  } catch (e) {
    logger.warn({ url, err: e }, 'Webhook 地址校验失败')
    return false
  }

  const body = JSON.stringify(payload)
  const timestamp = Date.now()
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await postOnce(
        url,
        body,
        timestamp,
        timeoutMs,
        options.headers,
        signed,
        options.validateResponse,
      )
      return true
    } catch (e: unknown) {
      const retryable = (e as WebhookDeliveryError | undefined)?.retryable !== false
      const isLast = attempt >= maxAttempts
      if (!retryable || isLast) {
        logger.warn(
          { url, attempt, retryable, err: e instanceof Error ? e.message : e },
          'Webhook 投递失败',
        )
        return false
      }
      const delay = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 1000
      logger.info({ url, attempt, delay }, 'Webhook 投递失败, 准备重试')
      await sleep(delay)
    }
  }
  return false
}

/**
 * 投递 Webhook, 成功返回 true; 地址非法/最终失败返回 false。
 * 失败只记录 warn/info 日志, 不抛异常, 避免阻断告警评估与报表落库。
 */
export async function sendSignedWebhook(
  url: string,
  payload: Record<string, unknown>,
  options: WebhookOptions = {},
): Promise<boolean> {
  return deliverWithRetry(url, payload, options, true)
}

/**
 * 投递机器人/通用 JSON Webhook（不附加 BI HMAC 签名头）。
 * 用于企业微信、钉钉等已有自身鉴权机制的接收方。
 */
export async function sendJsonWebhook(
  url: string,
  payload: Record<string, unknown>,
  options: WebhookOptions = {},
): Promise<boolean> {
  return deliverWithRetry(url, payload, options, false)
}
