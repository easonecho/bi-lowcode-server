/**
 * ============================================================================
 * 出站 Webhook 统一投递 (告警 / 报表)
 * ============================================================================
 * - SSRF 防护: 仅 http/https, 拒绝内网/回环/保留地址, 禁止跟随重定向
 * - 域名白名单: WEBHOOK_ALLOWED_HOSTS (逗号分隔, 支持精确域名与 *.suffix 通配);
 *   未配置时不做额外限制; 机器人渠道 (企微/钉钉) 使用固定域名, 不受该白名单影响
 * - 响应体上限: 默认 64KB, 超出部分截断, 避免恶意接收方无限响应占用内存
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
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024

export interface WebhookOptions {
  maxAttempts?: number
  timeoutMs?: number
  backoffMs?: number[]
  /** 响应体读取上限 (字节), 默认 64KB */
  maxResponseBytes?: number
  /** 是否应用 WEBHOOK_ALLOWED_HOSTS 白名单 (默认 true; 机器人渠道传 false) */
  requireAllowList?: boolean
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

function normalizeHost(hostname: string): string {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}

/**
 * 解析 WEBHOOK_ALLOWED_HOSTS 白名单 (逗号分隔)。
 * 支持精确域名/IP 与 `*.suffix` 通配 (通配不匹配裸域)。
 */
export function parseWebhookHostAllowList(raw = process.env.WEBHOOK_ALLOWED_HOSTS || ''): string[] {
  return raw
    .split(',')
    .map((entry) => normalizeHost(entry))
    .filter(Boolean)
}

/** 主机是否命中白名单; 白名单为空时视为不限制 */
export function isHostAllowedByList(hostname: string, allowList: string[]): boolean {
  if (allowList.length === 0) return true
  const host = normalizeHost(hostname)
  return allowList.some((entry) =>
    entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry,
  )
}

/** 响应体按字节上限读取; 超出部分截断, 避免恶意接收方无限响应占用内存 */
async function readResponseBody(res: Response, maxBytes: number): Promise<string> {
  const stream = res.body
  if (!stream || typeof stream.getReader !== 'function') {
    const text = await res.text().catch(() => '')
    return text.length > maxBytes ? text.slice(0, maxBytes) : text
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(chunk)
      total += chunk.byteLength
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function postOnce(
  url: string,
  body: string,
  timestamp: number,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
  signed = true,
  validateResponse?: (body: string) => boolean,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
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
      // 及时释放错误响应连接, 再按状态码决定是否重试
      await res.body?.cancel().catch(() => undefined)
      // 4xx (除 429) 属于配置/鉴权问题, 重试无意义
      throw deliveryError(`Webhook HTTP ${res.status}`, res.status >= 500 || res.status === 429)
    }
    // 始终按上限消费响应体: 避免接收方无限响应/连接悬挂, 也保证连接可复用
    const text = await readResponseBody(res, maxResponseBytes)
    if (validateResponse && !validateResponse(text)) {
      throw deliveryError('Webhook 响应体校验失败', false)
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 校验 Webhook 地址 (协议 + 域名白名单 + SSRF) */
export async function assertSafeWebhookUrl(
  url: string,
  options: { requireAllowList?: boolean } = {},
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('webhook 地址格式非法')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('webhook 仅支持 http/https')
  }
  if (options.requireAllowList !== false) {
    const allowList = parseWebhookHostAllowList()
    if (!isHostAllowedByList(parsed.hostname, allowList)) {
      throw new Error(
        `webhook 域名「${normalizeHost(parsed.hostname)}」不在 WEBHOOK_ALLOWED_HOSTS 白名单内`,
      )
    }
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
    await assertSafeWebhookUrl(url, { requireAllowList: options.requireAllowList })
  } catch (e) {
    logger.warn({ url, err: e }, 'Webhook 地址校验失败')
    return false
  }

  const body = JSON.stringify(payload)
  const timestamp = Date.now()
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES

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
        maxResponseBytes,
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
