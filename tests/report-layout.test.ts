import { describe, it, expect } from 'vitest'
import {
  parseLayoutComponents,
  normalizeLayoutAggregateSpec,
} from '../src/modules/report/report.service'

/**
 * 报表快照数据源: 编辑器保存的是 Dashboard.layout,
 * 这里守住「可见 + 已绑定数据集」的组件解析规则。
 */
describe('parseLayoutComponents', () => {
  it('解析出可见且绑定了数据集的组件', () => {
    const layout = {
      version: '1.0',
      canvas: {},
      components: [
        { type: 'bar', name: '销售趋势', visible: true, dataSource: { datasetId: 3 } },
        { type: 'pie', name: '占比', dataSource: { datasetId: 4 } },
      ],
    }
    expect(parseLayoutComponents(layout)).toEqual([
      { type: 'bar', name: '销售趋势', datasetId: 3 },
      { type: 'pie', name: '占比', datasetId: 4 },
    ])
  })

  it('跳过隐藏组件与未绑定数据集的组件', () => {
    const layout = {
      components: [
        { type: 'bar', name: '隐藏图', visible: false, dataSource: { datasetId: 1 } },
        { type: 'text', name: '文本' },
        { type: 'bar', name: '无数据集', dataSource: { datasetId: null } },
        { type: 'bar', name: '非法 ID', dataSource: { datasetId: -1 } },
      ],
    }
    expect(parseLayoutComponents(layout)).toEqual([])
  })

  it('容错非法布局结构', () => {
    expect(parseLayoutComponents(null)).toEqual([])
    expect(parseLayoutComponents(undefined)).toEqual([])
    expect(parseLayoutComponents({})).toEqual([])
    expect(parseLayoutComponents({ components: 'not-an-array' })).toEqual([])
    expect(parseLayoutComponents({ components: [null, 'x', 1] })).toEqual([])
  })

  it('透传保存看板时固化的聚合规格', () => {
    const aggregateSpec = {
      groupBy: ['月份'],
      metrics: [{ field: '销售额', aggregate: 'sum', alias: '销售额' }],
      limit: 2000,
    }
    expect(
      parseLayoutComponents({
        components: [
          { type: 'bar-chart', name: '销售趋势', dataSource: { datasetId: 5 }, aggregateSpec },
        ],
      }),
    ).toEqual([{ type: 'bar-chart', name: '销售趋势', datasetId: 5, aggregateSpec }])
  })
})

describe('normalizeLayoutAggregateSpec', () => {
  it('接受合法规格并补齐默认值', () => {
    expect(
      normalizeLayoutAggregateSpec({
        groupBy: ['月份'],
        metrics: [{ field: '销售额', aggregate: 'sum', alias: '销售额' }],
        orderBy: { field: '月份', direction: 'asc' },
        limit: 2000,
      }),
    ).toEqual({
      groupBy: ['月份'],
      metrics: [{ field: '销售额', aggregate: 'sum', alias: '销售额' }],
      orderBy: { field: '月份', direction: 'asc' },
      limit: 2000,
    })
  })

  it('丢弃 filters/params 等运行时状态, 只保留取数规格', () => {
    expect(
      normalizeLayoutAggregateSpec({
        groupBy: [],
        metrics: [{ field: '销售额', aggregate: 'avg', alias: 'value' }],
        filters: [{ field: '地区', operator: 'eq', value: '华东' }],
        params: { month: '2026-10' },
      }),
    ).toEqual({
      groupBy: [],
      metrics: [{ field: '销售额', aggregate: 'avg', alias: 'value' }],
      orderBy: undefined,
      limit: undefined,
    })
  })

  it('拒绝非法规格', () => {
    expect(normalizeLayoutAggregateSpec(null)).toBeNull()
    expect(normalizeLayoutAggregateSpec({})).toBeNull()
    expect(normalizeLayoutAggregateSpec({ metrics: [] })).toBeNull()
    expect(normalizeLayoutAggregateSpec({ metrics: [{ aggregate: 'unknown' }] })).toBeNull()
    expect(normalizeLayoutAggregateSpec({ metrics: [{ aggregate: 'sum' }] })).toBeNull()
    expect(
      normalizeLayoutAggregateSpec({
        groupBy: Array.from({ length: 11 }, (_, i) => `f${i}`),
        metrics: [{ field: 'v', aggregate: 'sum' }],
      }),
    ).toBeNull()
    expect(
      normalizeLayoutAggregateSpec({
        metrics: [{ field: 'v', aggregate: 'sum' }],
        limit: 0,
      }),
    ).toBeNull()
  })
})
