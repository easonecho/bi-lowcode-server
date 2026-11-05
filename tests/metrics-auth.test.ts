import { describe, expect, it } from 'vitest'
import {
  checkMetricsAccess,
  extractMetricsToken,
  isValidMetricsToken,
} from '../src/utils/metrics-auth'

describe('extractMetricsToken', () => {
  it('优先读取 Bearer 头', () => {
    expect(extractMetricsToken('Bearer metrics-token', undefined)).toBe('metrics-token')
    expect(extractMetricsToken('bearer metrics-token', 'query-token')).toBe('metrics-token')
    expect(extractMetricsToken('  Bearer   metrics-token  ', undefined)).toBe('metrics-token')
  })

  it('无 Bearer 头时回退 query token', () => {
    expect(extractMetricsToken(undefined, 'query-token')).toBe('query-token')
    expect(extractMetricsToken('Basic abc', 'query-token')).toBe('query-token')
  })

  it('缺失时返回空串', () => {
    expect(extractMetricsToken(undefined, undefined)).toBe('')
    expect(extractMetricsToken(undefined, ['a', 'b'])).toBe('')
  })
})

describe('isValidMetricsToken', () => {
  it('仅接受完全相同的 token', () => {
    expect(isValidMetricsToken('secret', 'secret')).toBe(true)
    expect(isValidMetricsToken('secret', 'other')).toBe(false)
    expect(isValidMetricsToken('secret', 'secret-longer')).toBe(false)
  })

  it('空 token 直接拒绝', () => {
    expect(isValidMetricsToken('', 'secret')).toBe(false)
    expect(isValidMetricsToken('secret', '')).toBe(false)
  })
})

describe('checkMetricsAccess', () => {
  it('配置 token 时校验 Bearer/query token', () => {
    expect(
      checkMetricsAccess({
        configuredToken: 'secret',
        providedToken: 'secret',
        nodeEnv: 'production',
      }),
    ).toBe('ok')
    expect(
      checkMetricsAccess({
        configuredToken: 'secret',
        providedToken: 'wrong',
        nodeEnv: 'development',
      }),
    ).toBe('unauthorized')
  })

  it('未配置 token: 生产环境拒绝, 非生产环境放行', () => {
    expect(
      checkMetricsAccess({ configuredToken: '', providedToken: '', nodeEnv: 'production' }),
    ).toBe('disabled-in-production')
    expect(
      checkMetricsAccess({ configuredToken: '  ', providedToken: '', nodeEnv: 'development' }),
    ).toBe('ok')
    expect(checkMetricsAccess({ configuredToken: '', providedToken: '', nodeEnv: 'test' })).toBe(
      'ok',
    )
  })
})
