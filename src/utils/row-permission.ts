/**
 * ============================================================================
 * BI 低代码平台 - 行级数据权限 (Row-Level Security) 纯函数工具
 * ============================================================================
 * 职责:
 *   - 校验规则条件 (字段名白名单, 防止 SQL 注入)
 *   - 将规则编译为 SQL WHERE 片段 + 参数数组 (SQL 数据集)
 *   - 在内存中按规则过滤数据行 (文件数据集)
 *   - 判断规则适用于哪个用户/角色/部门
 *
 * 语义:
 *   - 单条规则内多个条件为 AND
 *   - 同一用户命中的多条规则为 OR
 *   - 无命中规则 = 不过滤
 *
 * 占位符:
 *   {userId} {username} {deptId} {tenantId}
 * ============================================================================
 */

import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'

export type RowOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'notIn'
  | 'like'
  | 'isNull'
  | 'notNull'
  | 'between'

export interface RowCondition {
  field: string
  operator: RowOperator
  value?: unknown
}

export interface RowRule {
  subjectType: string
  subjectId?: number | null
  conditions: RowCondition[]
}

export interface RowVars {
  userId: number
  username?: string
  deptId?: number | null
  tenantId: number
}

export interface SubjectContext {
  userId: number
  roleIds: number[]
  deptId?: number | null
}

/** 仅允许字母/数字/下划线/中文, 阻断反引号、空格、注释等注入字符 */
const FIELD_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]+$/

const VALID_OPERATORS: RowOperator[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'notIn',
  'like',
  'isNull',
  'notNull',
  'between',
]

const PLACEHOLDER_KEYS = ['userId', 'username', 'deptId', 'tenantId'] as const
type PlaceholderKey = (typeof PLACEHOLDER_KEYS)[number]

/** 校验单个条件, 非法配置直接抛参数错误 (fail-fast) */
export function assertCondition(cond: RowCondition): void {
  if (!cond || typeof cond !== 'object') {
    throw new BizException(ErrorCode.PARAM_ERROR, '行级权限条件格式无效')
  }
  if (typeof cond.field !== 'string' || !FIELD_RE.test(cond.field)) {
    throw new BizException(ErrorCode.PARAM_ERROR, `行级权限字段名无效: ${String(cond.field)}`)
  }
  if (!VALID_OPERATORS.includes(cond.operator)) {
    throw new BizException(ErrorCode.PARAM_ERROR, `行级权限操作符无效: ${String(cond.operator)}`)
  }
}

/** 校验整条规则 */
export function assertRule(rule: RowRule): void {
  if (!Array.isArray(rule.conditions) || rule.conditions.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '行级权限规则至少需要一个条件')
  }
  rule.conditions.forEach(assertCondition)
}

/** 规则/权限条目是否适用于当前用户 (行级与列级权限共用) */
export function isSubjectApplicable(
  rule: { subjectType: string; subjectId?: number | null },
  ctx: SubjectContext,
): boolean {
  switch (rule.subjectType) {
    case 'all':
      return true
    case 'user':
      return rule.subjectId === ctx.userId
    case 'role':
      return rule.subjectId !== null && rule.subjectId !== undefined
        ? ctx.roleIds.includes(rule.subjectId)
        : false
    case 'dept':
      return (
        rule.subjectId !== null &&
        rule.subjectId !== undefined &&
        ctx.deptId !== null &&
        ctx.deptId !== undefined &&
        rule.subjectId === ctx.deptId
      )
    default:
      return false
  }
}

/** 规则是否适用于当前用户 */
export function isRuleApplicable(rule: RowRule, ctx: SubjectContext): boolean {
  return isSubjectApplicable(rule, ctx)
}

/** 解析占位符: 整串占位符保留原始类型, 内嵌占位符按字符串替换 */
function resolveScalar(raw: unknown, vars: RowVars): unknown {
  if (typeof raw !== 'string') return raw
  const exact = raw.match(/^\{(\w+)\}$/)
  if (exact && (PLACEHOLDER_KEYS as readonly string[]).includes(exact[1])) {
    return vars[exact[1] as PlaceholderKey] ?? null
  }
  return raw.replace(
    new RegExp(`\\{(${PLACEHOLDER_KEYS.join('|')})\\}`, 'g'),
    (_m, key: PlaceholderKey) => {
      const v = vars[key]
      return v === null || v === undefined ? '' : String(v)
    },
  )
}

/** in / notIn / between 的值统一成数组 */
function resolveList(raw: unknown, vars: RowVars): unknown[] {
  if (Array.isArray(raw)) return raw.map((v) => resolveScalar(v, vars))
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v !== '')
      .map((v) => resolveScalar(v, vars))
  }
  const single = resolveScalar(raw, vars)
  return single === null || single === undefined ? [] : [single]
}

/** 构建单个条件的 SQL 片段 (所有值走 ? 占位符) */
function buildConditionSql(cond: RowCondition, vars: RowVars): { sql: string; values: unknown[] } {
  assertCondition(cond)
  const field = `\`${cond.field}\``

  switch (cond.operator) {
    case 'isNull':
      return { sql: `${field} IS NULL`, values: [] }
    case 'notNull':
      return { sql: `${field} IS NOT NULL`, values: [] }
    case 'eq':
    case 'ne':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const value = resolveScalar(cond.value, vars)
      const opMap = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const
      return { sql: `${field} ${opMap[cond.operator]} ?`, values: [value] }
    }
    case 'in':
    case 'notIn': {
      const list = resolveList(cond.value, vars)
      if (list.length === 0) {
        // 空列表: in 恒 false, notIn 恒 true
        return { sql: cond.operator === 'in' ? '1 = 0' : '1 = 1', values: [] }
      }
      const placeholders = list.map(() => '?').join(', ')
      return {
        sql: `${field} ${cond.operator === 'in' ? 'IN' : 'NOT IN'} (${placeholders})`,
        values: list,
      }
    }
    case 'between': {
      const list = resolveList(cond.value, vars)
      if (list.length < 2) {
        throw new BizException(
          ErrorCode.PARAM_ERROR,
          `字段 "${cond.field}" 的 between 条件需要两个值`,
        )
      }
      return { sql: `${field} BETWEEN ? AND ?`, values: [list[0], list[1]] }
    }
    case 'like': {
      let value = resolveScalar(cond.value, vars)
      if (value === null || value === undefined) value = ''
      let pattern = String(value)
      if (!pattern.includes('%') && !pattern.includes('_')) pattern = `%${pattern}%`
      return { sql: `${field} LIKE ?`, values: [pattern] }
    }
    default:
      throw new BizException(ErrorCode.PARAM_ERROR, `不支持的操作符: ${String(cond.operator)}`)
  }
}

/**
 * 将多条规则编译为 WHERE 片段 (不含 WHERE 关键字)
 * - 规则内条件 AND
 * - 规则之间 OR
 * @returns null 表示无需过滤
 */
export function buildSqlWhereFromRules(
  rules: RowRule[],
  vars: RowVars,
): { clause: string; values: unknown[] } | null {
  if (!rules || rules.length === 0) return null
  const groupSql: string[] = []
  const values: unknown[] = []

  for (const rule of rules) {
    if (!Array.isArray(rule.conditions) || rule.conditions.length === 0) continue
    const parts: string[] = []
    for (const cond of rule.conditions) {
      const built = buildConditionSql(cond, vars)
      parts.push(built.sql)
      values.push(...built.values)
    }
    if (parts.length > 0) groupSql.push(`(${parts.join(' AND ')})`)
  }

  if (groupSql.length === 0) return null
  return { clause: groupSql.join(' OR '), values }
}

// ============================================================================
// 文件数据集: 内存过滤
// ============================================================================

function isBlank(v: unknown): boolean {
  return v === null || v === undefined
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function equalsLoose(actual: unknown, expected: unknown): boolean {
  if (isBlank(actual) && isBlank(expected)) return true
  const an = asNumber(actual)
  const en = asNumber(expected)
  if (an !== null && en !== null) return an === en
  return String(actual) === String(expected)
}

function compareOrdered(actual: unknown, expected: unknown): number | null {
  const an = asNumber(actual)
  const en = asNumber(expected)
  if (an !== null && en !== null) return an === en ? 0 : an < en ? -1 : 1
  if (isBlank(actual) || isBlank(expected)) return null
  const as = String(actual)
  const es = String(expected)
  return as === es ? 0 : as < es ? -1 : 1
}

/** SQL LIKE (%, _) 转正则 */
function likeToRegExp(pattern: string): RegExp {
  const source = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*')
    .replace(/_/g, '.')
  return new RegExp(`^${source}$`, 'i')
}

function matchCondition(row: Record<string, any>, cond: RowCondition, vars: RowVars): boolean {
  assertCondition(cond)
  const actual = row[cond.field]

  switch (cond.operator) {
    case 'isNull':
      return isBlank(actual)
    case 'notNull':
      return !isBlank(actual)
    case 'eq':
      return equalsLoose(actual, resolveScalar(cond.value, vars))
    case 'ne':
      return !equalsLoose(actual, resolveScalar(cond.value, vars))
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const cmp = compareOrdered(actual, resolveScalar(cond.value, vars))
      if (cmp === null) return false
      if (cond.operator === 'gt') return cmp > 0
      if (cond.operator === 'gte') return cmp >= 0
      if (cond.operator === 'lt') return cmp < 0
      return cmp <= 0
    }
    case 'in':
      return resolveList(cond.value, vars).some((v) => equalsLoose(actual, v))
    case 'notIn':
      return !resolveList(cond.value, vars).some((v) => equalsLoose(actual, v))
    case 'between': {
      const list = resolveList(cond.value, vars)
      if (list.length < 2) return false
      const low = compareOrdered(actual, list[0])
      const high = compareOrdered(actual, list[1])
      return low !== null && high !== null && low >= 0 && high <= 0
    }
    case 'like': {
      let value = resolveScalar(cond.value, vars)
      if (value === null || value === undefined) value = ''
      let pattern = String(value)
      if (!pattern.includes('%') && !pattern.includes('_')) pattern = `%${pattern}%`
      return likeToRegExp(pattern).test(String(actual ?? ''))
    }
    default:
      return false
  }
}

/** 按规则过滤数据行 (任一规则命中即保留) */
export function filterRowsByRules<T extends Record<string, any>>(
  rows: T[],
  rules: RowRule[],
  vars: RowVars,
): T[] {
  if (!rules || rules.length === 0) return rows
  const usable = rules.filter((r) => Array.isArray(r.conditions) && r.conditions.length > 0)
  if (usable.length === 0) return rows

  return rows.filter((row) =>
    usable.some((rule) => rule.conditions.every((cond) => matchCondition(row, cond, vars))),
  )
}
