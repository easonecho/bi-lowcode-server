/**
 * ============================================================================
 * 定时报表投递通道: 邮件 / 企业微信机器人 / 钉钉机器人
 * ============================================================================
 * - 邮件: 通过 SMTP (nodemailer) 发送 HTML + 纯文本摘要, 配置只来自环境变量
 * - 企业微信/钉钉: 复用安全 Webhook 投递器, 不附加 BI 的 HMAC 签名头,
 *   由机器人 URL (企业微信 key / 钉钉 access_token + 加签) 完成鉴权
 * - 所有失败都返回结构化结果, 不抛异常, 避免阻断投递记录落库
 * - 纯函数 (摘要/收件人/加签 URL) 单独导出, 便于单测
 * ============================================================================
 */

import { createHmac } from 'crypto'
import nodemailer from 'nodemailer'
import logger from './logger'
import { assertSafeWebhookUrl, sendJsonWebhook } from './webhook'

export type ReportChannel = 'inbox' | 'webhook' | 'email' | 'wecom' | 'dingtalk'

export interface ReportSummaryChart {
  name: string
  rowCount: number
  truncated?: boolean
  error?: string
}

export interface ReportSummary {
  title: string
  dashboardName: string
  chartCount: number
  generatedAt: string
  charts: ReportSummaryChart[]
}

export interface DeliveryResult {
  ok: boolean
  message: string
  /** false 表示配置/地址类永久性错误, 无需重试; true/缺省表示可重试 */
  retryable?: boolean
}

/**
 * 投递失败重试: 仅对 retryable !== false 的失败按指数退避重试。
 * 返回结果附带实际尝试次数, 便于投递记录展示。
 */
export async function withDeliveryRetry<T extends DeliveryResult>(
  send: () => Promise<T>,
  options: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T & { attempts: number }> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3))
  const delayMs = Math.max(0, Math.floor(options.delayMs ?? 1000))
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  let result: T | null = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = await send()
    if (result.ok || result.retryable === false) return { ...result, attempts: attempt }
    if (attempt < attempts && delayMs > 0) await sleep(delayMs * 2 ** (attempt - 1))
  }
  return { ...(result as T), attempts }
}

export interface SmtpConfig {
  host: string
  port: number
  secure: boolean
  user?: string
  pass?: string
  from: string
}

export interface RobotResponseResult {
  ok: boolean
  message?: string
}

/** 企业微信/钉钉机器人域名白名单 */
const ROBOT_HOSTS: Record<'wecom' | 'dingtalk', string> = {
  wecom: 'qyapi.weixin.qq.com',
  dingtalk: 'oapi.dingtalk.com',
}

const EMAIL_PATTERN = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/

/** 转义 HTML, 防止图表名/看板名破坏邮件正文 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

/** 按 UTF-8 字节截断, 用于机器人平台的正文大小限制 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let bytes = 0
  let result = ''
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    result += char
  }
  return result
}

/** 解析逗号/分号/空格分隔的邮箱, 返回合法与非法项 (去重) */
export function parseEmailRecipients(raw: string | null | undefined): {
  valid: string[]
  invalid: string[]
} {
  const parts = String(raw ?? '')
    .split(/[,;，；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    // 邮箱中不允许出现 CR/LF, 同时避免邮件头注入
    const normalized = part.replace(/[\r\n]/g, '')
    if (!EMAIL_PATTERN.test(normalized)) {
      invalid.push(part)
      continue
    }
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(normalized)
  }
  return { valid, invalid }
}

/** 从环境变量读取 SMTP 配置; 缺少 host/from 时返回 null */
export function readSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const host = String(env.SMTP_HOST ?? '').trim()
  const from = String(env.SMTP_FROM ?? '').trim()
  if (!host || !from) return null
  const parsedPort = Number(env.SMTP_PORT)
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587
  const user = String(env.SMTP_USER ?? '').trim() || undefined
  const pass = String(env.SMTP_PASS ?? '').trim() || undefined
  return {
    host,
    port,
    secure: String(env.SMTP_SECURE ?? '').toLowerCase() === 'true',
    user,
    pass,
    from,
  }
}

/**
 * 解析企业微信/钉钉机器人响应。
 * 机器人接口鉴权失败时仍返回 HTTP 200, 需检查 errcode 才能判定成功。
 */
export function parseRobotResponse(body: string): RobotResponseResult {
  try {
    const data = JSON.parse(body) as { errcode?: unknown; errmsg?: unknown }
    if (data && typeof data.errcode === 'number') {
      if (data.errcode === 0) return { ok: true }
      const message =
        typeof data.errmsg === 'string' && data.errmsg ? data.errmsg : `errcode ${data.errcode}`
      return { ok: false, message }
    }
    return { ok: true }
  } catch {
    // 非 JSON 响应无法判定业务错误, 以 HTTP 状态码为准
    return { ok: true }
  }
}

/** 报表摘要纯文本 (邮件正文/机器人 markdown 共用) */
export function buildReportSummaryText(summary: ReportSummary): string {
  const lines: string[] = [
    summary.title,
    `看板：${summary.dashboardName}`,
    `生成时间：${summary.generatedAt}`,
    `图表数量：${summary.chartCount}`,
    '',
  ]
  if (summary.charts.length === 0) {
    lines.push('本次报表没有可投递的图表数据。')
  } else {
    for (const chart of summary.charts) {
      const flags: string[] = []
      if (chart.truncated) flags.push('已截断')
      if (chart.error) flags.push(`查询失败: ${chart.error}`)
      lines.push(
        `- ${chart.name}：${chart.rowCount} 行${flags.length > 0 ? `（${flags.join('，')}）` : ''}`,
      )
    }
  }
  return lines.join('\n')
}

/** 邮件 HTML 正文 */
export function buildReportSummaryHtml(summary: ReportSummary): string {
  const rows = summary.charts
    .map((chart) => {
      const flags: string[] = []
      if (chart.truncated) flags.push('已截断')
      if (chart.error) flags.push(`查询失败: ${chart.error}`)
      const suffix = flags.length > 0 ? `（${flags.join('，')}）` : ''
      return `<li style="margin:6px 0">${escapeHtml(chart.name)}：${chart.rowCount} 行${escapeHtml(suffix)}</li>`
    })
    .join('')
  return [
    '<div style="font-family:system-ui,-apple-system,\'Segoe UI\',sans-serif;color:#111827">',
    `<h2 style="margin:0 0 8px;font-size:18px">${escapeHtml(summary.title)}</h2>`,
    `<p style="margin:4px 0;color:#4b5563">看板：${escapeHtml(summary.dashboardName)}</p>`,
    `<p style="margin:4px 0;color:#4b5563">生成时间：${escapeHtml(summary.generatedAt)}</p>`,
    `<p style="margin:4px 0;color:#4b5563">图表数量：${summary.chartCount}</p>`,
    summary.charts.length > 0
      ? `<ul style="padding-left:18px;margin:12px 0">${rows}</ul>`
      : '<p style="margin:12px 0">本次报表没有可投递的图表数据。</p>',
    '<p style="margin-top:16px;font-size:12px;color:#9ca3af">此邮件由 BI 低代码平台定时报表自动发送。</p>',
    '</div>',
  ].join('')
}

/** 企业微信 markdown 正文（4096 字节上限） */
export function buildWecomMarkdown(summary: ReportSummary): string {
  return truncateUtf8(buildReportSummaryText(summary), 4096)
}

/** 钉钉 markdown 正文 */
export function buildDingtalkMarkdown(summary: ReportSummary): string {
  return truncateUtf8(buildReportSummaryText(summary), 18000)
}

/**
 * 钉钉机器人加签 URL:
 *   sign = base64(hmacSHA256(secret, `${timestamp}\n${secret}`))
 * 未配置 secret 时原样返回（支持无加签机器人）。
 */
export function buildDingtalkSignedUrl(
  url: string,
  secret?: string | null,
  timestamp: number = Date.now(),
): string {
  const trimmedSecret = String(secret ?? '').trim()
  if (!trimmedSecret) return url
  const parsed = new URL(url)
  const sign = createHmac('sha256', trimmedSecret)
    .update(`${timestamp}\n${trimmedSecret}`)
    .digest('base64')
  parsed.searchParams.set('timestamp', String(timestamp))
  parsed.searchParams.set('sign', sign)
  return parsed.toString()
}

/** 校验机器人 URL 协议/SSRF/域名白名单 (机器人固定域名, 跳过通用 Webhook 白名单) */
export async function assertRobotUrl(url: string, channel: 'wecom' | 'dingtalk'): Promise<URL> {
  const parsed = await assertSafeWebhookUrl(url, { requireAllowList: false })
  const expectedHost = ROBOT_HOSTS[channel]
  if (parsed.hostname.toLowerCase() !== expectedHost) {
    throw new Error(
      channel === 'wecom'
        ? '企业微信机器人地址必须为 qyapi.weixin.qq.com'
        : '钉钉机器人地址必须为 oapi.dingtalk.com',
    )
  }
  return parsed
}

/** 发送邮件报表 */
export async function sendEmailReport(input: {
  recipients: string | null | undefined
  summary: ReportSummary
  attachments?: { filename: string; content: Buffer }[]
}): Promise<DeliveryResult> {
  const { valid, invalid } = parseEmailRecipients(input.recipients)
  if (valid.length === 0) {
    return { ok: false, retryable: false, message: '未填写有效的收件邮箱' }
  }
  if (invalid.length > 0) {
    return {
      ok: false,
      retryable: false,
      message: `收件邮箱格式不正确: ${invalid.slice(0, 3).join(', ')}`,
    }
  }

  const config = readSmtpConfig()
  if (!config) {
    return {
      ok: false,
      retryable: false,
      message: '未配置 SMTP 邮件服务（SMTP_HOST / SMTP_FROM）',
    }
  }

  try {
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: config.user && config.pass ? { user: config.user, pass: config.pass } : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    })
    await transporter.sendMail({
      from: config.from,
      to: valid.join(', '),
      subject: input.summary.title,
      text: buildReportSummaryText(input.summary),
      html: buildReportSummaryHtml(input.summary),
      attachments: input.attachments,
    })
    const withAttachment = input.attachments?.length ? '（含附件）' : ''
    return { ok: true, message: `邮件已发送至 ${valid.length} 个收件人${withAttachment}` }
  } catch (e) {
    logger.warn(
      { channel: 'email', recipientCount: valid.length, err: e instanceof Error ? e.message : e },
      '邮件报表投递失败',
    )
    return {
      ok: false,
      retryable: true,
      message: `邮件发送失败: ${e instanceof Error ? e.message : '未知错误'}`,
    }
  }
}

/** 发送企业微信机器人报表 */
export async function sendWecomReport(
  url: string,
  summary: ReportSummary,
): Promise<DeliveryResult> {
  try {
    await assertRobotUrl(url, 'wecom')
  } catch (e) {
    return {
      ok: false,
      retryable: false,
      message: e instanceof Error ? e.message : '企业微信机器人地址无效',
    }
  }

  let robotError = ''
  const ok = await sendJsonWebhook(
    url,
    {
      msgtype: 'markdown',
      markdown: { content: buildWecomMarkdown(summary) },
    },
    {
      timeoutMs: 8000,
      requireAllowList: false,
      validateResponse: (body) => {
        const result = parseRobotResponse(body)
        if (!result.ok && result.message) robotError = result.message
        return result.ok
      },
    },
  )
  return ok
    ? { ok: true, message: '报表已推送至企业微信机器人' }
    : {
        ok: false,
        retryable: true,
        message: `企业微信机器人推送失败${robotError ? `: ${robotError}` : ''}`,
      }
}

/** 发送钉钉机器人报表（支持加签） */
export async function sendDingtalkReport(
  url: string,
  secret: string | null | undefined,
  summary: ReportSummary,
): Promise<DeliveryResult> {
  try {
    await assertRobotUrl(url, 'dingtalk')
  } catch (e) {
    return {
      ok: false,
      retryable: false,
      message: e instanceof Error ? e.message : '钉钉机器人地址无效',
    }
  }

  let signedUrl = url
  try {
    signedUrl = buildDingtalkSignedUrl(url, secret)
  } catch (e) {
    return { ok: false, retryable: false, message: e instanceof Error ? e.message : '钉钉加签失败' }
  }

  let robotError = ''
  const ok = await sendJsonWebhook(
    signedUrl,
    {
      msgtype: 'markdown',
      markdown: {
        title: truncateUtf8(summary.title, 120),
        text: buildDingtalkMarkdown(summary),
      },
    },
    {
      timeoutMs: 8000,
      requireAllowList: false,
      validateResponse: (body) => {
        const result = parseRobotResponse(body)
        if (!result.ok && result.message) robotError = result.message
        return result.ok
      },
    },
  )
  return ok
    ? { ok: true, message: '报表已推送至钉钉机器人' }
    : {
        ok: false,
        retryable: true,
        message: `钉钉机器人推送失败${robotError ? `: ${robotError}` : ''}`,
      }
}
