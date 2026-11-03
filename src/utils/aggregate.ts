/**
 * ============================================================================
 * 聚合下推 (Aggregation Pushdown) 纯函数工具
 * ============================================================================
 * 职责:
 *   - 校验聚合规格 (字段名白名单, 防止 SQL 注入)
 *   - 为 SQL 数据集生成 `SELECT ... FROM (<datasetSql>) AS bi_agg_src GROUP BY ...` 查询
 *   - 为文件/抽取快照数据集提供内存聚合 (与 SQL 聚合语义保持一致)
 *
 * 语义:
 *   - groupBy 为空 = 全局聚合 (返回单行)
 *   - count(未指定 field) = COUNT(*)
 *   - avg/sum/max/min 忽略非数值/空值 (与 MySQL 行为一致)
 *   - filters 中引用数据集中不存在的字段会被忽略 (与前端联动过滤语义一致)
 * ============================================================================
 */

import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'
import { filterRowsByRules, type RowCondition } from './row-permission'

export type AggregateFn = 'sum' | 'avg' | 'count' | 'countDistinct' | 'max' | 'min'

export interface AggregateMetric {
  /** 度量字段; count 时可省略表示 COUNT(*) */
  field?: string
  aggregate: AggregateFn
  /** 输出列名, 缺省为 field 或 aggregate */
  alias?: string
}

export interface AggregateOrderBy {
  field: string
  direction?: 'asc' | 'desc'
}

export interface AggregateSpec {
  groupBy?: string[]
  metrics: AggregateMetric[]
  filters?: RowCondition[]
  orderBy?: AggregateOrderBy
  limit?: number
  offset?: number
}

export interface AggregateResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  /** 结果是否因 limit/offset 被截断（前端据此提示“仅显示前 N 组”） */
  truncated: boolean
}

/** 仅允许字母/数字/下划线/中文, 阻断反引号、空格、注释等注入字符 */
const IDENT_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]+$/

const DEFAULT_LIMIT = 2000
const MAX_LIMIT = 10000

/** 校验并返回合法标识符 (字段名/别名) */
export function assertIdentifier(name: string, label = '字段名'): string {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new BizException(ErrorCode.PARAM_ERROR, `${label}无效: ${String(name)}`)
  }
  return name
}

/** 给标识符加反引号 (调用前已校验) */
export function quoteIdentifier(name: string): string {
  return `\`${assertIdentifier(name)}\``
}

/** 限制分页大小 */
export function clampAggregateLimit(limit?: number): number {
  if (limit === undefined || limit === null) return DEFAULT_LIMIT
  const n = typeof limit === 'number' ? limit : parseInt(String(limit), 10)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT
  return Math.min(Math.floor(n), MAX_LIMIT)
}

/** 指标默认别名 */
export function metricAlias(metric: AggregateMetric): string {
  return metric.alias || metric.field || 'count'
}

/** 生成 SQL 聚合表达式, field 需为已解析的原始列名 */
export function buildAggregateExpression(aggregate: AggregateFn, field?: string): string {
  switch (aggregate) {
    case 'count':
      return field ? `COUNT(${quoteIdentifier(field)})` : 'COUNT(*)'
    case 'countDistinct':
      return field ? `COUNT(DISTINCT ${quoteIdentifier(field)})` : 'COUNT(*)'
    case 'sum':
    case 'avg':
    case 'max':
    case 'min': {
      if (!field) {
        throw new BizException(ErrorCode.PARAM_ERROR, `${aggregate} 需要指定度量字段`)
      }
      const fn = { sum: 'SUM', avg: 'AVG', max: 'MAX', min: 'MIN' }[aggregate]
      return `${fn}(${quoteIdentifier(field)})`
    }
    default:
      throw new BizException(ErrorCode.PARAM_ERROR, `不支持的聚合方式: ${String(aggregate)}`)
  }
}

/** 生成聚合 SQL: 原数据集 SQL 作为子查询, 外层 GROUP BY + 过滤 + 排序 + 分页 */
export function buildAggregateSql(opts: {
  sourceSql: string
  groupBy: { output: string; column: string }[]
  metrics: { expression: string; alias: string }[]
  whereClauses: string[]
  orderBy?: string
  limit: number
  offset: number
}): string {
  const selectParts = [
    ...opts.groupBy.map((g) => {
      const col = quoteIdentifier(g.column)
      return g.output === g.column ? col : `${col} AS ${quoteIdentifier(g.output)}`
    }),
    ...opts.metrics.map((m) => `${m.expression} AS ${quoteIdentifier(m.alias)}`),
  ]
  const wherePart = opts.whereClauses.length ? ` WHERE ${opts.whereClauses.join(' AND ')}` : ''
  const groupPart = opts.groupBy.length
    ? ` GROUP BY ${opts.groupBy.map((g) => quoteIdentifier(g.column)).join(', ')}`
    : ''
  const orderPart = opts.orderBy ? ` ORDER BY ${opts.orderBy}` : ''
  return `SELECT ${selectParts.join(', ')} FROM (${opts.sourceSql}) AS bi_agg_src${wherePart}${groupPart}${orderPart} LIMIT ? OFFSET ?`
}

// ============================================================================
// 内存聚合 (文件数据集 / 抽取快照)
// ============================================================================

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function compareValues(a: unknown, b: unknown): number {
  const an = toNumber(a)
  const bn = toNumber(b)
  if (an !== null && bn !== null) return an === bn ? 0 : an < bn ? -1 : 1
  const as = a === null || a === undefined ? '' : String(a)
  const bs = b === null || b === undefined ? '' : String(b)
  return as === bs ? 0 : as < bs ? -1 : 1
}

interface MetricAcc {
  sum: number
  numCount: number
  nonNullCount: number
  distinct: Set<string>
  best: unknown
  hasBest: boolean
}

function createAcc(): MetricAcc {
  return { sum: 0, numCount: 0, nonNullCount: 0, distinct: new Set(), best: null, hasBest: false }
}

function finalizeAcc(metric: AggregateMetric, acc: MetricAcc, rowsInGroup: number): unknown {
  switch (metric.aggregate) {
    case 'sum':
      return acc.sum
    case 'avg':
      return acc.numCount > 0 ? acc.sum / acc.numCount : null
    case 'count':
      return metric.field ? acc.nonNullCount : rowsInGroup
    case 'countDistinct':
      return acc.distinct.size
    case 'max':
    case 'min':
      return acc.hasBest ? acc.best : null
    default:
      return null
  }
}

/**
 * 对行数据执行内存聚合。
 * @param rows 已应用行级权限 / 字段配置后的行
 * @param spec 聚合规格
 */
export function aggregateRows(
  rows: Record<string, unknown>[],
  spec: AggregateSpec,
): AggregateResult {
  const groupBy = spec.groupBy ?? []
  const metrics = spec.metrics

  if (!Array.isArray(metrics) || metrics.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '至少需要一个聚合指标')
  }
  groupBy.forEach((f) => assertIdentifier(f, '分组字段'))
  for (const m of metrics) {
    if (m.field) assertIdentifier(m.field, '度量字段')
    assertIdentifier(metricAlias(m), '指标别名')
  }

  // 🔑 忽略数据集中不存在的筛选字段 (与前端 applyRowFilters 语义一致)
  const usableFilters = (spec.filters ?? []).filter(
    (f) => rows.length === 0 || Object.prototype.hasOwnProperty.call(rows[0], f.field),
  )
  const filteredRows =
    usableFilters.length > 0
      ? filterRowsByRules(rows, [{ subjectType: 'all', conditions: usableFilters }], {
          userId: 0,
          tenantId: 0,
        })
      : rows

  const groups = new Map<string, { keyValues: unknown[]; rowCount: number; accs: MetricAcc[] }>()

  for (const row of filteredRows) {
    const keyValues = groupBy.map((f) => row[f] ?? null)
    const key = JSON.stringify(keyValues)
    let group = groups.get(key)
    if (!group) {
      group = { keyValues, rowCount: 0, accs: metrics.map(() => createAcc()) }
      groups.set(key, group)
    }
    group.rowCount++

    metrics.forEach((metric, idx) => {
      const acc = group!.accs[idx]
      if (!metric.field) return
      const value = row[metric.field]
      if (value === null || value === undefined) return
      acc.nonNullCount++
      acc.distinct.add(String(value))
      if (metric.aggregate === 'max' || metric.aggregate === 'min') {
        if (
          !acc.hasBest ||
          (metric.aggregate === 'max' && compareValues(value, acc.best) > 0) ||
          (metric.aggregate === 'min' && compareValues(value, acc.best) < 0)
        ) {
          // 数值型统一转 number, 与 SQL MAX/MIN 返回类型一致
          const num = toNumber(value)
          acc.best = num !== null ? num : value
          acc.hasBest = true
        }
        return
      }
      const num = toNumber(value)
      if (num === null) return
      acc.sum += num
      acc.numCount++
    })
  }

  // groupBy 为空且无数据时仍返回一行 (COUNT(*)=0 等), 与 SQL 行为一致
  if (groups.size === 0 && groupBy.length === 0) {
    groups.set('[]', { keyValues: [], rowCount: 0, accs: metrics.map(() => createAcc()) })
  }

  const columns = [...groupBy, ...metrics.map(metricAlias)]
  let outRows: Record<string, unknown>[] = Array.from(groups.values()).map((group) => {
    const out: Record<string, unknown> = {}
    groupBy.forEach((f, idx) => {
      out[f] = group.keyValues[idx]
    })
    metrics.forEach((metric, idx) => {
      out[metricAlias(metric)] = finalizeAcc(metric, group.accs[idx], group.rowCount)
    })
    return out
  })

  if (spec.orderBy) {
    const { field, direction } = spec.orderBy
    if (!columns.includes(field)) {
      throw new BizException(ErrorCode.PARAM_ERROR, `排序字段不在聚合结果中: ${field}`)
    }
    const factor = direction === 'desc' ? -1 : 1
    outRows = outRows.sort((a, b) => factor * compareValues(a[field], b[field]))
  }

  const limit = clampAggregateLimit(spec.limit)
  const offset = Math.max(0, Math.floor(spec.offset ?? 0))
  const truncated = outRows.length > offset + limit
  const sliced = outRows.slice(offset, offset + limit)

  return { columns, rows: sliced, rowCount: sliced.length, truncated }
}
