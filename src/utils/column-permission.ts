/**
 * ============================================================================
 * BI 低代码平台 - 列级数据权限 (字段隐藏) 纯函数工具
 * ============================================================================
 * 语义:
 *   - 规则命中当前用户时, 其配置的字段从查询结果中移除
 *   - 多条规则取并集 (命中即隐藏), 未命中规则 = 不隐藏任何字段
 *   - 字段名以「展示名 (alias) 或原始列名」配置, 运行时两者都参与匹配
 * ============================================================================
 */

import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'

/** 字段定义最小结构 (避免依赖模块内 DTO) */
export interface ColumnFieldDefLike {
  name: string
  alias?: string | null
}

/** 查询结果最小结构 */
export interface ColumnScopedResult<T = Record<string, unknown>> {
  columns: string[]
  rows: T[]
  rowCount: number
}

/** 校验并规范化隐藏字段列表 (去空/去重/长度上限) */
export function normalizeDeniedFieldList(fields: unknown): string[] {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '至少需要选择一个隐藏字段')
  }
  const out: string[] = []
  for (const raw of fields) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (!name || name.length > 100) continue
    if (!out.includes(name)) out.push(name)
  }
  if (out.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '隐藏字段名无效')
  }
  if (out.length > 200) {
    throw new BizException(ErrorCode.PARAM_ERROR, '单条规则最多配置 200 个隐藏字段')
  }
  return out
}

/**
 * 将规则中的字段名展开为「展示名 + 原始名」集合。
 * 结果中若存在别名, 隐藏展示名即可; 同时保留原始名以便筛选/聚合接口识别。
 */
export function expandDeniedFields(fields: string[], defs?: ColumnFieldDefLike[]): Set<string> {
  const denied = new Set<string>()
  for (const field of fields) {
    denied.add(field)
    const def = defs?.find((d) => (d.alias || d.name) === field || d.name === field)
    if (def) {
      denied.add(def.name)
      denied.add(def.alias || def.name)
    }
  }
  return denied
}

/** 从查询结果中剔除被隐藏的列 (按输出列名匹配) */
export function filterResultColumns<T extends ColumnScopedResult>(
  result: T,
  denied: Set<string>,
): T {
  if (denied.size === 0) return result
  const columns = result.columns.filter((c) => !denied.has(c))
  if (columns.length === result.columns.length) return result

  const rows = result.rows.map((row) => {
    const next: Record<string, unknown> = {}
    for (const col of columns) next[col] = (row as Record<string, unknown>)[col]
    return next
  })
  return { ...result, columns, rows: rows as T['rows'] }
}

/** 聚合查询前校验: 分组/指标引用了被隐藏字段时拒绝, 避免通过聚合结果泄露 */
export function assertColumnsAllowed(
  fields: Array<string | undefined | null>,
  denied: Set<string>,
): void {
  for (const field of fields) {
    if (!field) continue
    if (denied.has(field)) {
      throw new BizException(
        ErrorCode.PARAM_ERROR,
        `字段 "${field}" 已被列级权限隐藏, 无法用于分组或聚合`,
      )
    }
  }
}
