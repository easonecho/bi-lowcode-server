import { describe, expect, it } from 'vitest'
import { aggregateRows, compareValue } from '../src/utils/alert-metrics'
import { matchCron, isSameMinute } from '../src/utils/cron'

const rows = [
  { amount: 10, region: 'A' },
  { amount: 20, region: 'B' },
  { amount: '30', region: 'A' },
  { amount: null, region: 'C' },
  { amount: 'x', region: 'D' },
]

describe('aggregateRows', () => {
  it('count 返回行数', () => {
    expect(aggregateRows(rows, null, 'count')).toBe(5)
  })

  it('sum/avg/max/min 忽略无法解析的数值', () => {
    expect(aggregateRows(rows, 'amount', 'sum')).toBe(60)
    expect(aggregateRows(rows, 'amount', 'avg')).toBe(20)
    expect(aggregateRows(rows, 'amount', 'max')).toBe(30)
    expect(aggregateRows(rows, 'amount', 'min')).toBe(10)
  })

  it('无有效数值或空字段返回 0', () => {
    expect(aggregateRows([], 'amount', 'sum')).toBe(0)
    expect(aggregateRows(rows, null, 'sum')).toBe(0)
  })
})

describe('compareValue', () => {
  it('支持 6 种比较符', () => {
    expect(compareValue(10, 'gt', 5)).toBe(true)
    expect(compareValue(10, 'gte', 10)).toBe(true)
    expect(compareValue(10, 'lt', 10)).toBe(false)
    expect(compareValue(10, 'lte', 10)).toBe(true)
    expect(compareValue(10, 'eq', 10)).toBe(true)
    expect(compareValue(10, 'ne', 10)).toBe(false)
  })

  it('未知比较符返回 false', () => {
    expect(compareValue(10, 'unknown', 5)).toBe(false)
  })
})

describe('matchCron', () => {
  const date = new Date(2026, 9, 26, 10, 30) // 2026-10-26 10:30 周一

  it('精确匹配分/时', () => {
    expect(matchCron('30 10 * * *', date)).toBe(true)
    expect(matchCron('31 10 * * *', date)).toBe(false)
  })

  it('支持步长与区间', () => {
    expect(matchCron('*/5 * * * *', date)).toBe(true)
    expect(matchCron('*/7 * * * *', date)).toBe(false)
    expect(matchCron('20-40 9-11 * * *', date)).toBe(true)
    expect(matchCron('20-29 10 * * *', date)).toBe(false)
  })

  it('支持逗号列表', () => {
    expect(matchCron('0,30 10 * * *', date)).toBe(true)
    expect(matchCron('10,20 10 * * *', date)).toBe(false)
  })

  it('非法表达式返回 false', () => {
    expect(matchCron('* * *', date)).toBe(false)
  })
})

describe('isSameMinute', () => {
  it('同一分钟内返回 true，跨分钟返回 false', () => {
    const a = new Date(2026, 9, 26, 10, 30, 10)
    const b = new Date(2026, 9, 26, 10, 30, 50)
    const c = new Date(2026, 9, 26, 10, 31, 0)
    expect(isSameMinute(a, b)).toBe(true)
    expect(isSameMinute(a, c)).toBe(false)
  })
})
