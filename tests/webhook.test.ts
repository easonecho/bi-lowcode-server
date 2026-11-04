import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendJsonWebhook } from '../src/utils/webhook'

vi.mock('../src/utils/network-guard', () => ({
  assertSafeDbHost: vi.fn(() => Promise.resolve(undefined)),
}))

const fetchMock = vi.fn()
const ROBOT_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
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
