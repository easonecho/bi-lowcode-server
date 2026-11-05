/**
 * 筛选候选值纯函数单测: 字段解析/权限隐藏、DISTINCT SQL 拼接、值归一化。
 */
import { describe, expect, it } from 'vitest'
import {
  buildDistinctSql,
  clampDistinctLimit,
  filterMaterializedRowsByParams,
  normalizeDistinctValues,
  resolveDistinctField,
} from '../src/modules/dataset/dataset-distinct.service'

describe('clampDistinctLimit', () => {
  it('默认 200，硬上限 500', () => {
    expect(clampDistinctLimit(undefined)).toBe(200)
    expect(clampDistinctLimit(0)).toBe(200)
    expect(clampDistinctLimit(9999)).toBe(500)
    expect(clampDistinctLimit(50)).toBe(50)
  })
})

describe('resolveDistinctField', () => {
  const fields = [
    { name: 'region', alias: '区域', visible: true, computed: false },
    { name: 'sales', alias: '销售额', visible: false, computed: false },
    { name: 'profit', alias: '利润', visible: true, computed: true },
  ] as any

  it('展示别名映射回原始列名', () => {
    expect(resolveDistinctField('区域', fields, new Set())).toEqual({
      display: '区域',
      raw: 'region',
      computed: false,
    })
  })

  it('使用原始列名查询时仍返回别名作为展示字段', () => {
    expect(resolveDistinctField('region', fields, new Set())).toEqual({
      display: '区域',
      raw: 'region',
      computed: false,
    })
  })

  it('列级权限隐藏字段拒绝', () => {
    expect(() => resolveDistinctField('region', fields, new Set(['区域']))).toThrow()
  })

  it('visible=false 字段拒绝', () => {
    expect(() => resolveDistinctField('销售额', fields, new Set())).toThrow()
  })

  it('非法标识符拒绝', () => {
    expect(() => resolveDistinctField('region or 1=1', fields, new Set())).toThrow()
  })

  it('计算字段标记用于 SQL 路径降级', () => {
    expect(resolveDistinctField('利润', fields, new Set())).toMatchObject({ computed: true })
  })
})

describe('buildDistinctSql', () => {
  it('生成 DISTINCT 子查询并多取 1 行判断截断', () => {
    const { sql, values } = buildDistinctSql({
      scopedSql: 'SELECT region FROM sales WHERE tenant_id = ?',
      rawField: 'region',
      limit: 200,
    })
    expect(sql).toContain('SELECT DISTINCT `region` AS `value`')
    expect(sql).toContain(
      'FROM (SELECT region FROM sales WHERE tenant_id = ?) AS `bi_distinct_src`',
    )
    expect(sql).toContain('LIMIT 201')
    expect(values).toEqual([])
  })

  it('搜索关键字转义 LIKE 通配符并追加参数', () => {
    const { sql, values } = buildDistinctSql({
      scopedSql: 'SELECT region FROM sales',
      rawField: 'region',
      limit: 10,
      search: '100%_a',
    })
    expect(sql).toContain('CAST(`region` AS CHAR) LIKE ?')
    expect(values).toEqual(['%100\\%\\_a%'])
  })
})

describe('filterMaterializedRowsByParams', () => {
  const rows = [
    { region: '华东', city: '上海' },
    { region: '华东', city: '杭州' },
    { region: '华南', city: '深圳' },
  ]
  const columns = ['region', 'city']

  it('按父筛选器字段等值过滤', () => {
    expect(filterMaterializedRowsByParams(rows, columns, { region: '华东' })).toEqual([
      { region: '华东', city: '上海' },
      { region: '华东', city: '杭州' },
    ])
  })

  it('多选值按逗号拆分匹配', () => {
    expect(filterMaterializedRowsByParams(rows, columns, { region: '华东,华南' })).toHaveLength(3)
  })

  it('忽略与列名不匹配的参数', () => {
    expect(filterMaterializedRowsByParams(rows, columns, { unknown: 'x', region: '' })).toEqual(rows)
  })
})

describe('normalizeDistinctValues', () => {
  it('去空、去重、按自然序排序并截断', () => {
    const result = normalizeDistinctValues(['B', 'A', null, '', 'A', 'C'], { limit: 2 })
    expect(result).toEqual({ values: ['A', 'B'], truncated: true })
  })

  it('数字字符串按数值排序', () => {
    const result = normalizeDistinctValues(['10', '2', '1'], { limit: 10 })
    expect(result.values).toEqual(['1', '2', '10'])
    expect(result.truncated).toBe(false)
  })

  it('搜索只保留包含关键字的值 (大小写不敏感)', () => {
    const result = normalizeDistinctValues(['华东', '华南', 'North'], {
      limit: 10,
      search: '华',
    })
    expect(result.values).toEqual(['华东', '华南'])
  })
})
