import { describe, expect, it } from 'vitest'
import {
  clientMetricsSchema,
  sanitizeClientText,
} from '../src/modules/client-metrics/client-metrics.dto'

describe('sanitizeClientText', () => {
  it('移除控制字符并保留换行/制表符', () => {
    expect(sanitizeClientText('a\u0000b\u0007c\n\td', 100)).toBe('abc\n\td')
  })

  it('按上限截断', () => {
    expect(sanitizeClientText('abcdef', 3)).toBe('abc')
  })
})

describe('clientMetricsSchema', () => {
  it('解析异常上报并清洗字段', () => {
    const parsed = clientMetricsSchema.parse({
      body: {
        kind: 'error',
        source: 'window-error',
        message: 'boom\u0000',
        stack: 'stack trace',
        route: '/dashboard',
      },
    })
    expect(parsed.body).toMatchObject({
      kind: 'error',
      source: 'window-error',
      level: 'error',
      message: 'boom',
      stack: 'stack trace',
      route: '/dashboard',
    })
  })

  it('拒绝未知来源/空消息/非法性能值', () => {
    expect(
      clientMetricsSchema.safeParse({
        body: { kind: 'error', source: 'unknown', message: 'boom' },
      }).success,
    ).toBe(false)
    expect(
      clientMetricsSchema.safeParse({
        body: { kind: 'error', source: 'vue-error', message: '' },
      }).success,
    ).toBe(false)
    expect(
      clientMetricsSchema.safeParse({
        body: { kind: 'vitals', route: '/dashboard', lcpMs: -1 },
      }).success,
    ).toBe(false)
    expect(
      clientMetricsSchema.safeParse({
        body: { kind: 'vitals', route: '/dashboard', cls: Number.POSITIVE_INFINITY },
      }).success,
    ).toBe(false)
  })

  it('解析 Web Vitals 并清洗 route', () => {
    const parsed = clientMetricsSchema.parse({
      body: {
        kind: 'vitals',
        route: '/dashboard\u0000',
        lcpMs: 1200.4,
        fcpMs: 800,
        ttfbMs: 120,
        cls: 0.123,
      },
    })
    expect(parsed.body).toMatchObject({
      kind: 'vitals',
      route: '/dashboard',
      lcpMs: 1200.4,
      fcpMs: 800,
      ttfbMs: 120,
      cls: 0.123,
    })
  })
})
