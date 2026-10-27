import { describe, expect, it } from 'vitest'
import {
  assertColumnsAllowed,
  expandDeniedFields,
  filterResultColumns,
  normalizeDeniedFieldList,
} from '../src/utils/column-permission'

describe('normalizeDeniedFieldList', () => {
  it('去空、去重、保留顺序', () => {
    expect(normalizeDeniedFieldList([' 成本 ', '成本', '', '利润率'])).toEqual(['成本', '利润率'])
  })

  it('空列表/非法值抛参数错误', () => {
    expect(() => normalizeDeniedFieldList([])).toThrow('至少需要选择一个隐藏字段')
    expect(() => normalizeDeniedFieldList([1, null, '  '])).toThrow('隐藏字段名无效')
  })
})

describe('expandDeniedFields', () => {
  const defs = [
    { name: 'cost_amount', alias: '成本' },
    { name: 'profit_rate', alias: null },
  ]

  it('按展示名配置时同时隐藏原始列名', () => {
    const denied = expandDeniedFields(['成本'], defs)
    expect(denied.has('成本')).toBe(true)
    expect(denied.has('cost_amount')).toBe(true)
  })

  it('按原始列名配置时同样命中 (别名与原始名一致)', () => {
    const denied = expandDeniedFields(['profit_rate'], defs)
    expect(denied.has('profit_rate')).toBe(true)
  })

  it('未匹配到字段定义时仅保留原值', () => {
    const denied = expandDeniedFields(['unknown'])
    expect([...denied]).toEqual(['unknown'])
  })
})

describe('filterResultColumns', () => {
  const result = {
    columns: ['region', 'cost_amount', 'profit'],
    rows: [
      { region: '华东', cost_amount: 100, profit: 20 },
      { region: '华南', cost_amount: 80, profit: 30 },
    ],
    rowCount: 2,
  }

  it('剔除隐藏列并同步清理行数据', () => {
    const filtered = filterResultColumns(result, new Set(['cost_amount']))
    expect(filtered.columns).toEqual(['region', 'profit'])
    expect(filtered.rows).toEqual([
      { region: '华东', profit: 20 },
      { region: '华南', profit: 30 },
    ])
    expect(filtered.rowCount).toBe(2)
  })

  it('没有隐藏列时原样返回', () => {
    expect(filterResultColumns(result, new Set())).toBe(result)
    expect(filterResultColumns(result, new Set(['not_exist']))).toBe(result)
  })
})

describe('assertColumnsAllowed', () => {
  it('引用被隐藏字段时拒绝', () => {
    expect(() => assertColumnsAllowed(['region', 'cost_amount'], new Set(['cost_amount']))).toThrow(
      '已被列级权限隐藏',
    )
  })

  it('允许空值与可见字段', () => {
    expect(() => assertColumnsAllowed([undefined, 'region'], new Set(['cost_amount']))).not.toThrow()
  })
})
