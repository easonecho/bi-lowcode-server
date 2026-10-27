/**
 * 聚合下推工具单测
 * - 内存聚合语义 (文件数据集/抽取快照)
 * - SQL 聚合语句构建
 * - 字段白名单校验
 */
import { describe, it, expect } from 'vitest'
import {
  aggregateRows,
  assertIdentifier,
  buildAggregateExpression,
  buildAggregateSql,
  clampAggregateLimit,
  quoteIdentifier,
  type AggregateSpec,
} from '../src/utils/aggregate'

const rows = [
  { region: '华东', city: '上海', amount: 100, qty: 2, customer: 'A' },
  { region: '华东', city: '杭州', amount: 200, qty: 3, customer: 'B' },
  { region: '华南', city: '深圳', amount: 300, qty: 1, customer: 'A' },
  { region: '华南', city: '广州', amount: '400', qty: 4, customer: 'C' },
]

describe('aggregateRows', () => {
  it('按维度聚合 sum/avg/count/countDistinct/max/min', () => {
    const spec: AggregateSpec = {
      groupBy: ['region'],
      metrics: [
        { field: 'amount', aggregate: 'sum', alias: 'amount' },
        { field: 'qty', aggregate: 'avg', alias: 'avgQty' },
        { aggregate: 'count', alias: 'cnt' },
        { field: 'customer', aggregate: 'countDistinct', alias: 'customers' },
        { field: 'amount', aggregate: 'max', alias: 'maxAmount' },
        { field: 'qty', aggregate: 'min', alias: 'minQty' },
      ],
      orderBy: { field: 'amount', direction: 'desc' },
    }
    const result = aggregateRows(rows, spec)

    expect(result.columns).toEqual([
      'region',
      'amount',
      'avgQty',
      'cnt',
      'customers',
      'maxAmount',
      'minQty',
    ])
    expect(result.rows).toEqual([
      { region: '华南', amount: 700, avgQty: 2.5, cnt: 2, customers: 2, maxAmount: 400, minQty: 1 },
      { region: '华东', amount: 300, avgQty: 2.5, cnt: 2, customers: 2, maxAmount: 200, minQty: 2 },
    ])
  })

  it('多维度分组', () => {
    const result = aggregateRows(rows, {
      groupBy: ['region', 'city'],
      metrics: [{ field: 'amount', aggregate: 'sum' }],
    })
    expect(result.rows).toHaveLength(4)
    expect(result.columns).toEqual(['region', 'city', 'amount'])
  })

  it('筛选条件生效, 且忽略数据集中不存在的字段', () => {
    const result = aggregateRows(rows, {
      groupBy: ['region'],
      metrics: [{ field: 'amount', aggregate: 'sum' }],
      filters: [
        { field: 'city', operator: 'in', value: ['上海', '深圳'] },
        { field: 'notExists', operator: 'eq', value: 'x' },
      ],
    })
    expect(result.rows).toEqual([
      { region: '华东', amount: 100 },
      { region: '华南', amount: 300 },
    ])
  })

  it('全局聚合 (无分组) 与空数据 COUNT', () => {
    const result = aggregateRows(rows, {
      metrics: [{ field: 'amount', aggregate: 'sum' }, { aggregate: 'count' }],
    })
    expect(result.rows).toEqual([{ amount: 1000, count: 4 }])

    const empty = aggregateRows([], {
      metrics: [{ aggregate: 'count' }, { field: 'amount', aggregate: 'sum' }],
    })
    expect(empty.rows).toEqual([{ count: 0, amount: 0 }])
  })

  it('分页与排序', () => {
    const result = aggregateRows(rows, {
      groupBy: ['region'],
      metrics: [{ field: 'amount', aggregate: 'sum' }],
      orderBy: { field: 'amount', direction: 'asc' },
      limit: 1,
      offset: 1,
    })
    expect(result.rows).toEqual([{ region: '华南', amount: 700 }])
  })

  it('非法排序字段抛错', () => {
    expect(() =>
      aggregateRows(rows, {
        groupBy: ['region'],
        metrics: [{ field: 'amount', aggregate: 'sum' }],
        orderBy: { field: 'qty' },
      }),
    ).toThrow('排序字段不在聚合结果中')
  })
})

describe('SQL 构建与校验', () => {
  it('生成子查询 + GROUP BY + 过滤 + 排序 + 分页', () => {
    const sql = buildAggregateSql({
      sourceSql: 'SELECT * FROM sales',
      groupBy: [{ output: '地区', column: 'region' }],
      metrics: [{ expression: 'SUM(`amount`)', alias: 'amount' }],
      whereClauses: ['(`region` = ?)'],
      orderBy: '`amount` DESC',
      limit: 10,
      offset: 0,
    })
    expect(sql).toBe(
      'SELECT `region` AS `地区`, SUM(`amount`) AS `amount` FROM (SELECT * FROM sales) AS bi_agg_src WHERE (`region` = ?) GROUP BY `region` ORDER BY `amount` DESC LIMIT ? OFFSET ?',
    )
  })

  it('count / countDistinct / 非法字段', () => {
    expect(buildAggregateExpression('count')).toBe('COUNT(*)')
    expect(buildAggregateExpression('count', 'city')).toBe('COUNT(`city`)')
    expect(buildAggregateExpression('countDistinct', 'city')).toBe('COUNT(DISTINCT `city`)')
    expect(buildAggregateExpression('sum', 'amount')).toBe('SUM(`amount`)')
  })

  it('标识符白名单', () => {
    expect(assertIdentifier('销售额_2024')).toBe('销售额_2024')
    expect(() => assertIdentifier('amount; DROP TABLE x')).toThrow('字段名无效')
    expect(() => quoteIdentifier('a`b')).toThrow('字段名无效')
  })

  it('分页大小限制', () => {
    expect(clampAggregateLimit(undefined)).toBe(2000)
    expect(clampAggregateLimit(0)).toBe(2000)
    expect(clampAggregateLimit(99999)).toBe(10000)
    expect(clampAggregateLimit(500)).toBe(500)
  })
})
