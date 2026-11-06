import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertSafeWebhookUrl,
  parseWebhookHostAllowList,
  sendJsonWebhook,
} from '../src/utils/webhook'

vi.mock('../src/utils/network-guard', () => ({
  assertSafeDbHost: vi.fn(() => Promise.resolve(undefined)),
}))

const fetchMock = vi.fn()
const ROBOT_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('WEBHOOK_ALLOWED_HOSTS', '')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('sendJsonWebhook 响应校验', () => {
  it('HTTP 200 且响应体校验通过时成功', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ errcode: 0 }), { status: 200 }))

    const ok = await sendJsonWebhook(
      ROBOT_URL,
      { msgtype: 'markdown' },
      {
        maxAttempts: 1,
        validateResponse: (body) => JSON.parse(body).errcode === 0,
      },
    )

    expect(ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('HTTP 200 但响应体校验失败时返回 false 且不重试', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' }), {
        status: 200,
      }),
    )

    const ok = await sendJsonWebhook(
      ROBOT_URL,
      { msgtype: 'markdown' },
      {
        maxAttempts: 3,
        backoffMs: [0],
        validateResponse: (body) => JSON.parse(body).errcode === 0,
      },
    )

    expect(ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('不附加 BI HMAC 签名头', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }))

    await sendJsonWebhook(ROBOT_URL, { msgtype: 'markdown' }, { maxAttempts: 1 })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['X-BI-Timestamp']).toBeUndefined()
    expect(headers['X-BI-Signature']).toBeUndefined()
  })
})

describe('出站域名白名单', () => {
  it('解析时忽略空项并统一小写', () => {
    expect(parseWebhookHostAllowList(' A.com , ,*.B.com , ')).toEqual(['a.com', '*.b.com'])
  })

  it('未配置白名单时不限制域名', async () => {
    vi.stubEnv('WEBHOOK_ALLOWED_HOSTS', '')
    const parsed = await assertSafeWebhookUrl('https://hooks.example.com/callback')
    expect(parsed.hostname).toBe('hooks.example.com')
  })

  it('精确域名与 *.suffix 通配均按配置放行', async () => {
    vi.stubEnv('WEBHOOK_ALLOWED_HOSTS', 'hooks.example.com, *.corp.example.com')
    await expect(assertSafeWebhookUrl('https://hooks.example.com/x')).resolves.toBeInstanceOf(URL)
    await expect(assertSafeWebhookUrl('https://bi.corp.example.com/x')).resolves.toBeInstanceOf(
      URL,
    )
  })

  it('未命中白名单时拒绝 (通配不匹配裸域)', async () => {
    vi.stubEnv('WEBHOOK_ALLOWED_HOSTS', 'hooks.example.com,*.corp.example.com')
    await expect(assertSafeWebhookUrl('https://evil.example.com/x')).rejects.toThrow(
      'WEBHOOK_ALLOWED_HOSTS',
    )
    await expect(assertSafeWebhookUrl('https://corp.example.com/x')).rejects.toThrow(
      'WEBHOOK_ALLOWED_HOSTS',
    )
  })

  it('机器人固定域名可跳过通用白名单', async () => {
    vi.stubEnv('WEBHOOK_ALLOWED_HOSTS', 'hooks.example.com')
    await expect(
      assertSafeWebhookUrl('https://qyapi.weixin.qq.com/x', { requireAllowList: false }),
    ).resolves.toBeInstanceOf(URL)
  })

  it('非法 URL 与非法协议拒绝', async () => {
    await expect(assertSafeWebhookUrl('not-a-url')).rejects.toThrow('格式非法')
    await expect(assertSafeWebhookUrl('ftp://hooks.example.com/x')).rejects.toThrow('http/https')
  })
})

describe('响应体读取上限', () => {
  it('超出上限的部分被截断, 校验函数只收到上限内内容', async () => {
    let received = ''
    fetchMock.mockResolvedValue(new Response('abcdefghijklmnopqrstuvwxyz', { status: 200 }))

    const ok = await sendJsonWebhook(
      'https://hooks.example.com/x',
      { ping: true },
      {
        maxAttempts: 1,
        maxResponseBytes: 8,
        validateResponse: (body) => {
          received = body
          return true
        },
      },
    )

    expect(ok).toBe(true)
    expect(received).toBe('abcdefgh')
  })
})
