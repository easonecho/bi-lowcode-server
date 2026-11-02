import { describe, expect, it } from 'vitest'
import { isValidCron } from '../src/utils/cron'
import { shouldRunExtract } from '../src/utils/extract-refresh'

describe('isValidCron', () => {
  it('接受标准 5 段表达式', () => {
    expect(isValidCron('* * * * *')).toBe(true)
    expect(isValidCron('*/5 * * * *')).toBe(true)
    expect(isValidCron('0 9 * * 1')).toBe(true)
    expect(isValidCron('0 0-23/1 * * *')).toBe(false) // 区间步长不在支持范围
    expect(isValidCron('30 8 1-5 * *')).toBe(true)
  })

  it('拒绝段数不足/非法取值', () => {
    expect(isValidCron('0 * * *')).toBe(false)
    expect(isValidCron('0 * * * * *')).toBe(false)
    expect(isValidCron('60 * * * *')).toBe(false)
    expect(isValidCron('0 24 * * *')).toBe(false)
    expect(isValidCron('0 0 32 * *')).toBe(false)
    expect(isValidCron('0 0 * 13 *')).toBe(false)
    expect(isValidCron('0 0 * * 7')).toBe(false)
    expect(isValidCron('* * * * abc')).toBe(false)
    expect(isValidCron('*/0 * * * *')).toBe(false)
    expect(isValidCron('5-1 * * * *')).toBe(false)
  })
})

describe('shouldRunExtract', () => {
  const at = (minute: number, hour = 10) => new Date(2026, 10, 2, hour, minute)

  it('未启用或 cron 为空/非法时不执行', () => {
    const now = at(0)
    expect(
      shouldRunExtract(
        { refreshEnabled: false, refreshCron: '0 * * * *', lastAutoRunAt: null },
        now,
      ),
    ).toBe(false)
    expect(
      shouldRunExtract({ refreshEnabled: true, refreshCron: null, lastAutoRunAt: null }, now),
    ).toBe(false)
    expect(
      shouldRunExtract({ refreshEnabled: true, refreshCron: 'bad', lastAutoRunAt: null }, now),
    ).toBe(false)
  })

  it('cron 命中时执行', () => {
    expect(
      shouldRunExtract(
        { refreshEnabled: true, refreshCron: '0 * * * *', lastAutoRunAt: null },
        at(0),
      ),
    ).toBe(true)
    expect(
      shouldRunExtract(
        { refreshEnabled: true, refreshCron: '*/5 * * * *', lastAutoRunAt: null },
        at(15),
      ),
    ).toBe(true)
    expect(
      shouldRunExtract(
        { refreshEnabled: true, refreshCron: '0 * * * *', lastAutoRunAt: null },
        at(5),
      ),
    ).toBe(false)
  })

  it('同一分钟不重复执行', () => {
    const now = at(0)
    expect(
      shouldRunExtract(
        { refreshEnabled: true, refreshCron: '0 * * * *', lastAutoRunAt: at(0, 10) },
        now,
      ),
    ).toBe(false)
    expect(
      shouldRunExtract(
        { refreshEnabled: true, refreshCron: '0 * * * *', lastAutoRunAt: at(0, 9) },
        now,
      ),
    ).toBe(true)
  })
})
