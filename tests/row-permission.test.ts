import { describe, expect, it } from 'vitest'
import {
  buildSqlWhereFromRules,
  filterRowsByRules,
  isRuleApplicable,
  type RowRule,
} from '../src/utils/row-permission'

const vars = { userId: 7, username: 'alice', deptId: 3, tenantId: 1 }

describe('buildSqlWhereFromRules', () => {
  it('规则内 AND、规则之间 OR, 值按顺序参数化', () => {
    const rules: RowRule[] = [
      {
        subjectType: 'user',
        subjectId: 7,
        conditions: [{ field: 'amount', operator: 'gt', value: 1000 }],
      },
      {
        subjectType: 'dept',
        subjectId: 3,
        conditions: [
          { field: 'region', operator: 'eq', value: '{username}' },
          { field: 'status', operator: 'in', value: ['A', 'B'] },
        ],
      },
    ]

    expect(buildSqlWhereFromRules(rules, vars)).toEqual({
      clause: '(`amount` > ?) OR (`region` = ? AND `status` IN (?, ?))',
      values: [1000, 'alice', 'A', 'B'],
    })
  })

  it('整串占位符保留原始类型', () => {
    const rules: RowRule[] = [
      {
        subjectType: 'all',
        conditions: [{ field: 'owner_id', operator: 'eq', value: '{userId}' }],
      },
    ]
    expect(buildSqlWhereFromRules(rules, vars)).toEqual({
      clause: '(`owner_id` = ?)',
      values: [7],
    })
  })

  it('like 未带通配符时自动包裹 %', () => {
    const rules: RowRule[] = [
      { subjectType: 'all', conditions: [{ field: 'region', operator: 'like', value: '华东' }] },
    ]
    expect(buildSqlWhereFromRules(rules, vars)).toEqual({
      clause: '(`region` LIKE ?)',
      values: ['%华东%'],
    })
  })

  it('isNull / between / 空 in 列表', () => {
    const rules: RowRule[] = [
      {
        subjectType: 'all',
        conditions: [
          { field: 'deleted_at', operator: 'isNull' },
          { field: 'amount', operator: 'between', value: [10, 20] },
        ],
      },
      {
        subjectType: 'role',
        subjectId: 2,
        conditions: [{ field: 'status', operator: 'in', value: '' }],
      },
    ]
    expect(buildSqlWhereFromRules(rules, vars)).toEqual({
      clause: '(`deleted_at` IS NULL AND `amount` BETWEEN ? AND ?) OR (1 = 0)',
      values: [10, 20],
    })
  })

  it('非法字段名直接拒绝', () => {
    const rules: RowRule[] = [
      {
        subjectType: 'all',
        conditions: [{ field: 'region` OR 1=1 --', operator: 'eq', value: 'x' }],
      },
    ]
    expect(() => buildSqlWhereFromRules(rules, vars)).toThrow(/字段名无效/)
  })

  it('无规则或空条件返回 null', () => {
    expect(buildSqlWhereFromRules([], vars)).toBeNull()
    expect(
      buildSqlWhereFromRules([{ subjectType: 'all', conditions: [] }], vars),
    ).toBeNull()
  })
})

describe('filterRowsByRules', () => {
  const rows = [
    { id: 1, amount: 1500, region: 'alice', status: 'A' },
    { id: 2, amount: 500, region: 'alice', status: 'B' },
    { id: 3, amount: 2000, region: 'bob', status: 'A' },
    { id: 4, amount: 1800, region: 'carol', status: 'A' },
  ]

  it('多规则 OR、规则内 AND', () => {
    const rules: RowRule[] = [
      {
        subjectType: 'user',
        subjectId: 7,
        conditions: [
          { field: 'region', operator: 'eq', value: '{username}' },
          { field: 'amount', operator: 'gte', value: 1000 },
        ],
      },
      {
        subjectType: 'dept',
        subjectId: 3,
        conditions: [{ field: 'amount', operator: 'gt', value: 1900 }],
      },
    ]
    expect(filterRowsByRules(rows, rules, vars).map((r) => r.id)).toEqual([1, 3])
  })

  it('字符串数字按数值比较, like / notIn 生效', () => {
    const numericRows = [
      { id: 1, amount: '120', region: '华东-上海' },
      { id: 2, amount: '80', region: '华北-北京' },
    ]
    const rules: RowRule[] = [
      {
        subjectType: 'all',
        conditions: [
          { field: 'amount', operator: 'gt', value: '100' },
          { field: 'region', operator: 'like', value: '%华东%' },
          { field: 'region', operator: 'notIn', value: '华北' },
        ],
      },
    ]
    expect(filterRowsByRules(numericRows, rules, vars).map((r) => r.id)).toEqual([1])
  })

  it('无可用规则时原样返回', () => {
    expect(filterRowsByRules(rows, [], vars)).toEqual(rows)
  })
})

describe('isRuleApplicable', () => {
  const ctx = { userId: 7, roleIds: [2, 3], deptId: 3 }

  it('按用户 / 角色 / 部门 / 全员匹配', () => {
    expect(isRuleApplicable({ subjectType: 'all', conditions: [] }, ctx)).toBe(true)
    expect(
      isRuleApplicable({ subjectType: 'user', subjectId: 7, conditions: [] }, ctx),
    ).toBe(true)
    expect(
      isRuleApplicable({ subjectType: 'user', subjectId: 8, conditions: [] }, ctx),
    ).toBe(false)
    expect(
      isRuleApplicable({ subjectType: 'role', subjectId: 2, conditions: [] }, ctx),
    ).toBe(true)
    expect(
      isRuleApplicable({ subjectType: 'role', subjectId: 9, conditions: [] }, ctx),
    ).toBe(false)
    expect(
      isRuleApplicable({ subjectType: 'dept', subjectId: 3, conditions: [] }, ctx),
    ).toBe(true)
    expect(
      isRuleApplicable({ subjectType: 'dept', subjectId: 4, conditions: [] }, ctx),
    ).toBe(false)
  })
})
