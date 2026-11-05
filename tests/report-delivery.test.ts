import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertRobotUrl,
  buildDingtalkSignedUrl,
  buildReportSummaryHtml,
  buildReportSummaryText,
  buildWecomMarkdown,
  escapeHtml,
  parseEmailRecipients,
  parseRobotResponse,
  readSmtpConfig,
  sendDingtalkReport,
  sendEmailReport,
  sendWecomReport,
  truncateUtf8,
  withDeliveryRetry,
  type ReportSummary,
} from '../src/utils/report-delivery'

const { safeUrlMock, sendJsonMock, sendMailMock } = vi.hoisted(() => ({
  safeUrlMock: vi.fn((url: string) => Promise.resolve(new URL(url))),
  sendJsonMock: vi.fn(
    (
      _url: string,
      _payload: Record<string, unknown>,
      _options?: { timeoutMs?: number; validateResponse?: (body: string) => boolean },
    ) => Promise.resolve(true),
  ),
  sendMailMock: vi.fn(() => Promise.resolve({ accepted: [] })),
}))

vi.mock('../src/utils/webhook', () => ({
  assertSafeWebhookUrl: safeUrlMock,
  sendJsonWebhook: sendJsonMock,
}))

vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({ sendMail: sendMailMock })),
  },
}))

const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']
const originalEnv: Record<string, string | undefined> = {}

function buildSummary(overrides: Partial<ReportSummary> = {}): ReportSummary {
  return {
    title: '【定时报表】销售看板 2026-11-04 09:00',
    dashboardName: '销售看板',
    chartCount: 2,
    generatedAt: '2026-11-04T01:00:00.000Z',
    charts: [
      { name: '销售趋势', rowCount: 12 },
      { name: '区域分布', rowCount: 5, truncated: true, error: '查询超时' },
    ],
    ...overrides,
  }
}

function setSmtpEnv() {
  process.env.SMTP_HOST = 'smtp.example.com'
  process.env.SMTP_PORT = '465'
  process.env.SMTP_SECURE = 'true'
  process.env.SMTP_USER = 'bi@example.com'
  process.env.SMTP_PASS = 'secret'
  process.env.SMTP_FROM = 'BI 报表 <bi@example.com>'
}

beforeEach(() => {
  vi.clearAllMocks()
  sendJsonMock.mockResolvedValue(true)
  sendMailMock.mockResolvedValue({ accepted: [] })
  for (const key of SMTP_KEYS) {
    originalEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of SMTP_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

describe('escapeHtml / truncateUtf8', () => {
  it('转义 HTML 特殊字符', () => {
    expect(escapeHtml('<script>"&\'')).toBe('&lt;script&gt;&quot;&amp;&#39;')
  })

  it('按 UTF-8 字节截断且不拆分多字节字符', () => {
    expect(truncateUtf8('数据报表', 6)).toBe('数据')
    expect(truncateUtf8('数据报表', 0)).toBe('')
    expect(truncateUtf8('😀A', 2)).toBe('')
  })
})

describe('parseEmailRecipients', () => {
  it('支持逗号/分号/空白分隔并去重', () => {
    const result = parseEmailRecipients('A@b.com;c@d.com, a@b.com  e@f.com')
    expect(result.valid).toEqual(['A@b.com', 'c@d.com', 'e@f.com'])
    expect(result.invalid).toEqual([])
  })

  it('识别非法邮箱且不进入 valid', () => {
    const result = parseEmailRecipients('bad@, @bad.com, ok@example.com')
    expect(result.valid).toEqual(['ok@example.com'])
    expect(result.invalid).toEqual(['bad@', '@bad.com'])
  })

  it('空输入返回空结果', () => {
    expect(parseEmailRecipients(null)).toEqual({ valid: [], invalid: [] })
    expect(parseEmailRecipients('   ')).toEqual({ valid: [], invalid: [] })
  })
})

describe('readSmtpConfig', () => {
  it('缺少 host/from 时返回 null', () => {
    expect(readSmtpConfig({})).toBeNull()
    expect(readSmtpConfig({ SMTP_HOST: 'smtp.example.com' })).toBeNull()
    expect(readSmtpConfig({ SMTP_FROM: 'bi@example.com' })).toBeNull()
  })

  it('解析端口/SSL/账号，非法端口回退 587', () => {
    expect(
      readSmtpConfig({
        SMTP_HOST: 'smtp.example.com',
        SMTP_FROM: 'bi@example.com',
        SMTP_PORT: '465',
        SMTP_SECURE: 'TRUE',
        SMTP_USER: 'user',
        SMTP_PASS: 'pass',
      }),
    ).toEqual({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      from: 'bi@example.com',
      user: 'user',
      pass: 'pass',
    })

    expect(
      readSmtpConfig({ SMTP_HOST: 'h', SMTP_FROM: 'f', SMTP_PORT: 'not-a-number' })?.port,
    ).toBe(587)
  })
})

describe('报表摘要构建', () => {
  it('纯文本包含看板、时间与图表状态', () => {
    const text = buildReportSummaryText(buildSummary())
    expect(text).toContain('【定时报表】销售看板 2026-11-04 09:00')
    expect(text).toContain('看板：销售看板')
    expect(text).toContain('图表数量：2')
    expect(text).toContain('- 销售趋势：12 行')
    expect(text).toContain('- 区域分布：5 行（已截断，查询失败: 查询超时）')
  })

  it('没有图表时给出提示', () => {
    expect(buildReportSummaryText(buildSummary({ charts: [], chartCount: 0 }))).toContain(
      '本次报表没有可投递的图表数据',
    )
  })

  it('HTML 正文转义图表名中的特殊字符', () => {
    const html = buildReportSummaryHtml(
      buildSummary({ charts: [{ name: '<script>alert(1)</script>', rowCount: 1 }] }),
    )
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
  })

  it('企业微信 markdown 不超过 4096 字节', () => {
    const summary = buildSummary({
      charts: Array.from({ length: 300 }, (_, index) => ({
        name: `图表-${index}-超长名称超长名称超长名称`,
        rowCount: index,
      })),
    })
    const markdown = buildWecomMarkdown(summary)
    expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThanOrEqual(4096)
    expect(markdown.startsWith(summary.title)).toBe(true)
  })
})

describe('parseRobotResponse', () => {
  it('errcode=0 视为成功', () => {
    expect(parseRobotResponse(JSON.stringify({ errcode: 0, errmsg: 'ok' }))).toEqual({ ok: true })
  })

  it('errcode!=0 返回业务错误信息', () => {
    expect(
      parseRobotResponse(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' })),
    ).toEqual({ ok: false, message: 'invalid webhook url' })

    expect(parseRobotResponse(JSON.stringify({ errcode: 400 }))).toEqual({
      ok: false,
      message: 'errcode 400',
    })
  })

  it('非 JSON 或无 errcode 时按 HTTP 状态视为成功', () => {
    expect(parseRobotResponse('ok')).toEqual({ ok: true })
    expect(parseRobotResponse(JSON.stringify({ success: true }))).toEqual({ ok: true })
  })
})

describe('buildDingtalkSignedUrl', () => {
  const url = 'https://oapi.dingtalk.com/robot/send?access_token=abc'

  it('未配置 secret 时原样返回', () => {
    expect(buildDingtalkSignedUrl(url, null)).toBe(url)
    expect(buildDingtalkSignedUrl(url, '   ')).toBe(url)
  })

  it('按钉钉算法追加 timestamp 与 sign', () => {
    const signed = buildDingtalkSignedUrl(url, 'SECdemo123', 1700000000000)
    const parsed = new URL(signed)
    expect(parsed.searchParams.get('access_token')).toBe('abc')
    expect(parsed.searchParams.get('timestamp')).toBe('1700000000000')
    expect(parsed.searchParams.get('sign')).toBe('imhjUyccMWrEIuwTZX5N+pQn4Ak5Z73kYWY/9M8b3wA=')
  })
})

describe('assertRobotUrl', () => {
  const cases = [
    ['wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'],
    ['dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=abc'],
  ] as const

  it('白名单域名通过校验', async () => {
    for (const [channel, url] of cases) {
      const parsed = await assertRobotUrl(url, channel)
      expect(parsed.hostname).toBe(new URL(url).hostname)
    }
  })

  it('非白名单域名拒绝', async () => {
    await expect(assertRobotUrl('https://evil.example.com/hook', 'wecom')).rejects.toThrow(
      '企业微信机器人地址必须为 qyapi.weixin.qq.com',
    )
    await expect(assertRobotUrl('https://evil.example.com/hook', 'dingtalk')).rejects.toThrow(
      '钉钉机器人地址必须为 oapi.dingtalk.com',
    )
  })
})

describe('sendEmailReport', () => {
  it('无有效收件人时直接失败', async () => {
    expect((await sendEmailReport({ recipients: null, summary: buildSummary() })).ok).toBe(false)
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('存在非法邮箱时不发送', async () => {
    const result = await sendEmailReport({
      recipients: 'bad@, ok@example.com',
      summary: buildSummary(),
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('收件邮箱格式不正确')
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('缺少 SMTP 配置时返回明确提示', async () => {
    const result = await sendEmailReport({ recipients: 'ok@example.com', summary: buildSummary() })
    expect(result).toEqual({
      ok: false,
      retryable: false,
      message: '未配置 SMTP 邮件服务（SMTP_HOST / SMTP_FROM）',
    })
    expect(sendMailMock).not.toHaveBeenCalled()
  })

  it('SMTP 配置完整时按收件人发送', async () => {
    setSmtpEnv()
    const result = await sendEmailReport({
      recipients: 'a@example.com, b@example.com',
      summary: buildSummary(),
    })

    expect(result).toEqual({ ok: true, message: '邮件已发送至 2 个收件人' })
    expect(sendMailMock).toHaveBeenCalledTimes(1)
    const mail = sendMailMock.mock.calls[0][0] as {
      from: string
      to: string
      subject: string
      text: string
      html: string
      attachments?: { filename: string; content: Buffer }[]
    }
    expect(mail.from).toBe('BI 报表 <bi@example.com>')
    expect(mail.to).toBe('a@example.com, b@example.com')
    expect(mail.subject).toBe('【定时报表】销售看板 2026-11-04 09:00')
    expect(mail.text).toContain('销售趋势')
    expect(mail.html).toContain('销售趋势')
  })

  it('携带 PDF 附件时透传附件并提示', async () => {
    setSmtpEnv()
    const content = Buffer.from('%PDF-1.3')
    const result = await sendEmailReport({
      recipients: 'ok@example.com',
      summary: buildSummary(),
      attachments: [{ filename: '销售看板-20261105.pdf', content }],
    })

    expect(result).toEqual({ ok: true, message: '邮件已发送至 1 个收件人（含附件）' })
    const mail = sendMailMock.mock.calls[0][0] as {
      attachments?: { filename: string; content: Buffer }[]
    }
    expect(mail.attachments).toEqual([{ filename: '销售看板-20261105.pdf', content }])
  })

  it('发送异常转为失败结果', async () => {
    setSmtpEnv()
    sendMailMock.mockRejectedValueOnce(new Error('smtp down'))

    const result = await sendEmailReport({ recipients: 'ok@example.com', summary: buildSummary() })
    expect(result).toEqual({ ok: false, retryable: true, message: '邮件发送失败: smtp down' })
  })
})

describe('sendWecomReport', () => {
  const url = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'

  it('推送 markdown 并返回成功', async () => {
    const result = await sendWecomReport(url, buildSummary())
    expect(result).toEqual({ ok: true, message: '报表已推送至企业微信机器人' })
    expect(sendJsonMock).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        msgtype: 'markdown',
        markdown: expect.objectContaining({ content: expect.stringContaining('销售趋势') }),
      }),
      expect.objectContaining({ timeoutMs: 8000 }),
    )
  })

  it('机器人响应 errcode!=0 时返回业务错误', async () => {
    sendJsonMock.mockImplementationOnce((_url, _payload, options) =>
      Promise.resolve(
        options?.validateResponse?.(
          JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' }),
        ) ?? true,
      ),
    )

    const result = await sendWecomReport(url, buildSummary())
    expect(result).toEqual({
      ok: false,
      retryable: true,
      message: '企业微信机器人推送失败: invalid webhook url',
    })
  })

  it('域名不符合白名单时不发起请求', async () => {
    const result = await sendWecomReport('https://evil.example.com/hook', buildSummary())
    expect(result.ok).toBe(false)
    expect(result.message).toBe('企业微信机器人地址必须为 qyapi.weixin.qq.com')
    expect(sendJsonMock).not.toHaveBeenCalled()
  })

  it('投递失败返回失败结果', async () => {
    sendJsonMock.mockResolvedValueOnce(false)
    const result = await sendWecomReport(url, buildSummary())
    expect(result).toEqual({ ok: false, retryable: true, message: '企业微信机器人推送失败' })
  })
})

describe('withDeliveryRetry', () => {
  it('可重试失败按指数退避重试后成功', async () => {
    let calls = 0
    const sleeps: number[] = []
    const result = await withDeliveryRetry(
      async () => {
        calls += 1
        return calls < 3
          ? { ok: false, retryable: true, message: 'network error' }
          : { ok: true, message: 'ok' }
      },
      { attempts: 3, delayMs: 100, sleep: async (ms) => sleeps.push(ms) },
    )

    expect(result).toEqual({ ok: true, message: 'ok', attempts: 3 })
    expect(sleeps).toEqual([100, 200])
  })

  it('永久性失败不重试', async () => {
    let calls = 0
    const result = await withDeliveryRetry(
      async () => {
        calls += 1
        return { ok: false, retryable: false, message: 'config missing' }
      },
      { attempts: 3, delayMs: 0 },
    )

    expect(calls).toBe(1)
    expect(result).toEqual({ ok: false, retryable: false, message: 'config missing', attempts: 1 })
  })

  it('重试耗尽后返回最后一次结果', async () => {
    let calls = 0
    const result = await withDeliveryRetry(
      async () => {
        calls += 1
        return { ok: false, retryable: true, message: 'still down' }
      },
      { attempts: 3, delayMs: 0 },
    )

    expect(calls).toBe(3)
    expect(result.ok).toBe(false)
    expect(result.attempts).toBe(3)
  })
})

describe('sendDingtalkReport', () => {
  const url = 'https://oapi.dingtalk.com/robot/send?access_token=abc'

  it('配置密钥时使用加签 URL', async () => {
    const result = await sendDingtalkReport(url, 'SECdemo123', buildSummary())
    expect(result).toEqual({ ok: true, message: '报表已推送至钉钉机器人' })

    const [requestUrl, payload] = sendJsonMock.mock.calls[0] as unknown as [
      string,
      { msgtype: string; markdown: { title: string; text: string } },
    ]
    const parsed = new URL(requestUrl)
    expect(parsed.searchParams.has('timestamp')).toBe(true)
    expect(parsed.searchParams.has('sign')).toBe(true)
    expect(payload.msgtype).toBe('markdown')
    expect(payload.markdown.title).toBe('【定时报表】销售看板 2026-11-04 09:00')
    expect(payload.markdown.text).toContain('销售趋势')
  })

  it('未配置密钥时使用原始 URL', async () => {
    await sendDingtalkReport(url, null, buildSummary())
    expect(sendJsonMock).toHaveBeenCalledWith(
      url,
      expect.any(Object),
      expect.objectContaining({ timeoutMs: 8000 }),
    )
  })

  it('域名不符合白名单时不发起请求', async () => {
    const result = await sendDingtalkReport('https://evil.example.com/hook', null, buildSummary())
    expect(result.ok).toBe(false)
    expect(result.message).toBe('钉钉机器人地址必须为 oapi.dingtalk.com')
    expect(sendJsonMock).not.toHaveBeenCalled()
  })
})
