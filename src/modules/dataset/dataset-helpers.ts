/**
 * ============================================================================
 * 数据集纯函数工具
 * - 参数化 SQL: {{paramName}} → ? 占位符 + values
 * - 字段配置: 别名映射 / 类型转换 / 计算字段
 * - 表达式校验 / 字段定义解析 / limit 收敛
 * ============================================================================
 */

import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { compileExpression, createFieldEvaluator } from '../../utils/expression'
import type { FieldDef, ParamDef } from './dataset.dto'

export interface ParamValues {
  [key: string]: any
}

/**
 * 将 SQL 中的 {{paramName}} 替换为参数值
 * - 数字类型: 直接替换为数字
 * - 字符串类型: 转义单引号后用引号包裹
 * - 日期类型: 转义后用引号包裹
 * - 未提供值: 使用参数默认值, 无默认值时返回 NULL
 */
export function applyParamsToSql(
  sql: string,
  paramValues: ParamValues,
  paramDefs?: ParamDef[],
): { sql: string; values: any[] } {
  // 合并默认值
  const merged: ParamValues = {}
  if (paramDefs && Array.isArray(paramDefs)) {
    for (const def of paramDefs) {
      merged[def.name] = def.defaultValue !== undefined ? def.defaultValue : null
    }
  }
  if (paramValues) {
    Object.assign(merged, paramValues)
  }

  // P2 安全修复: 统一使用 ? 占位符 + values 数组, 杜绝 SQL 注入
  const values: any[] = []
  const finalSql = sql.replace(/\{\{(\w+)\}\}/g, (_match, paramName: string) => {
    const val = merged[paramName]
    if (val === null || val === undefined) {
      values.push(null)
    } else if (typeof val === 'boolean') {
      values.push(val ? 1 : 0)
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      values.push(val)
    } else {
      // 字符串/日期: 直接作为参数值传给 prepared statement
      values.push(val)
    }
    return '?'
  })

  return { sql: finalSql, values }
}

/** 校验必填参数 */
export function validateParams(paramValues: ParamValues | undefined, paramDefs?: ParamDef[]) {
  if (!paramDefs || !Array.isArray(paramDefs) || paramDefs.length === 0) return
  for (const def of paramDefs) {
    if (def.required) {
      const val = paramValues?.[def.name]
      if (val === undefined || val === null || val === '') {
        throw new BizException(ErrorCode.PARAM_ERROR, `参数 ${def.name} 是必填项`)
      }
    }
  }
}

/**
 * 对查询结果行应用字段配置
 * - 别名映射: row[name] -> row[alias]
 * - 类型转换: 将值转为指定类型
 * - 计算字段: 基于 expression 添加虚拟字段 (安全表达式引擎, 编译一次逐行求值)
 */
export function applyFieldConfig(
  rows: any[],
  fieldDefs?: FieldDef[],
): { rows: any[]; columns: string[] } {
  if (!fieldDefs || !Array.isArray(fieldDefs) || fieldDefs.length === 0) {
    const columns = rows.length > 0 ? Object.keys(rows[0]) : []
    return { rows, columns }
  }

  const visibleFields = fieldDefs.filter((f) => f.visible !== false)
  const plainFields = visibleFields.filter((f) => !f.computed)
  const computedFields = fieldDefs.filter((f) => f.computed && f.expression)
  // 🔑 预构建字段索引: 原来的逐行 `fieldDefs.find(...)` 在 5000 行 × 50 列时是 O(n·m)，
  //   大结果集会显著放大 CPU；这里一次建表，把每行原本的线性查找降为 O(1)。
  const configuredKeys = new Set<string>()
  for (const f of fieldDefs) {
    configuredKeys.add(f.name)
    if (f.alias) configuredKeys.add(f.alias)
  }

  // 🔑 编译一次 (编译失败 = 配置错误, fail-fast 抛出带字段名的中文错误)
  const evaluators = computedFields.map((f) => {
    const compiled = compileExpression(f.expression!)
    if (!compiled.ok) {
      throw new BizException(
        ErrorCode.PARAM_ERROR,
        `计算字段 "${f.alias || f.name}" 表达式无效: ${compiled.error}`,
      )
    }
    return { def: f, evaluator: createFieldEvaluator(f.expression!) }
  })

  const transformedRows = rows.map((row) => {
    const newRow: any = {}

    // 处理普通字段 (别名映射 + 类型转换)
    for (const f of plainFields) {
      const rawVal = row[f.name]
      const targetKey = f.alias || f.name
      newRow[targetKey] = convertType(rawVal, f.type)
    }

    // 处理计算字段 (运行期错误如 "字符串做算术" → null)
    for (const { def: f, evaluator } of evaluators) {
      const targetKey = f.alias || f.name
      newRow[targetKey] = evaluator.eval(row)
    }

    // 保留未配置的字段 (不在 fieldDefs 中的原始字段)
    for (const key of Object.keys(row)) {
      if (!Object.prototype.hasOwnProperty.call(newRow, key) && !configuredKeys.has(key)) {
        newRow[key] = row[key]
      }
    }

    return newRow
  })

  // 构建列名 (别名优先)
  const columns = plainFields
    .map((f) => f.alias || f.name)
    .concat(computedFields.map((f) => f.alias || f.name))

  // 合并原始列
  if (rows.length > 0) {
    const originalKeys = Object.keys(rows[0])
    for (const key of originalKeys) {
      if (!columns.includes(key) && !configuredKeys.has(key)) {
        columns.push(key)
      }
    }
  }

  return { rows: transformedRows, columns }
}

/** 类型转换 */
export function convertType(val: any, type?: string): any {
  if (val === null || val === undefined) return val
  if (!type) return val
  switch (type) {
    case 'number': {
      const n = Number(val)
      return Number.isFinite(n) ? n : null
    }
    case 'string':
      return String(val)
    case 'boolean':
      return Boolean(val) || val === 1 || val === 'true'
    case 'date':
      return val instanceof Date ? val.toISOString().slice(0, 10) : String(val)
    case 'datetime':
      return val instanceof Date ? val.toISOString() : String(val)
    default:
      return val
  }
}

/**
 * 🔑 保存/更新数据集时校验 fields 中的计算字段表达式 (编译期 fail-fast)
 */
export function validateComputedExpressions(fieldDefs?: FieldDef[]): void {
  if (!fieldDefs || !Array.isArray(fieldDefs)) return
  for (const f of fieldDefs) {
    if (f.computed && f.expression) {
      const compiled = compileExpression(f.expression)
      if (!compiled.ok) {
        throw new BizException(
          ErrorCode.PARAM_ERROR,
          `计算字段 "${f.alias || f.name || '(未命名)'}" 表达式无效: ${compiled.error}`,
        )
      }
    }
  }
}

/** 🔑 fields 可能以 JSON 字符串或数组形式存储, 统一解析为字段定义数组 */
export function normalizeFieldDefs(fields: unknown): FieldDef[] | undefined {
  if (Array.isArray(fields)) return fields as FieldDef[]
  if (typeof fields === 'string' && fields.trim()) {
    try {
      const parsed = JSON.parse(fields)
      return Array.isArray(parsed) ? (parsed as FieldDef[]) : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** 外部查询默认返回行数：避免未传 limit 时把整表拉回应用内存 */
export const DEFAULT_QUERY_LIMIT = 5000
/** 单次查询硬上限：DTO、缓存 key、SQL LIMIT 统一使用该值 */
export const MAX_QUERY_LIMIT = 10000

/** 筛选器候选值默认返回数量 */
export const DISTINCT_DEFAULT_LIMIT = 200
/** 筛选器候选值单次硬上限 (避免筛选器下拉变成全表扫描) */
export const DISTINCT_MAX_LIMIT = 500

export function sanitizeLimit(limit: unknown): number | null {
  if (limit === undefined || limit === null) return null
  const n = typeof limit === 'number' ? limit : parseInt(String(limit), 10)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n > MAX_QUERY_LIMIT) return MAX_QUERY_LIMIT
  return Math.floor(n)
}

/** 判断 SQL 末尾是否已有顶层 LIMIT (支持 `LIMIT 10`、`LIMIT ?`、`LIMIT 10 OFFSET 5`) */
export function sqlHasTrailingLimit(sql: string): boolean {
  const body = sql.trim().replace(/;+\s*$/, '')
  return /\bLIMIT\s+(?:\d+|\?)(?:\s*,\s*(?:\d+|\?))?(?:\s+OFFSET\s+(?:\d+|\?))?\s*$/i.test(body)
}

/**
 * 给 SQL 追加行数限制。
 * - 原 SQL 已有 LIMIT 时包一层子查询，避免出现 `LIMIT 10 LIMIT 5000` 语法错误
 * - 参数化占位符由调用方继续放在 values 中，这里只拼接安全的整数字面量
 */
export function applyLimitToSql(sql: string, limit: number): string {
  const body = sql.trim().replace(/;+\s*$/, '')
  const safeLimit = Math.max(1, Math.floor(limit))
  if (sqlHasTrailingLimit(body)) {
    return `SELECT * FROM (${body}) AS bi_limit_src LIMIT ${safeLimit}`
  }
  return `${body} LIMIT ${safeLimit}`
}

/**
 * 服务端分页 SQL 构造。
 * - 需要按指定列排序时统一包一层子查询，避免原 SQL 自带 LIMIT / ORDER BY 冲突
 * - 原 SQL 自带顶层 LIMIT 时也包一层，否则 `LIMIT 10 OFFSET 100` 语法错误
 * - 未指定排序且原 SQL 无 LIMIT 时直接追加，保留原 SQL 的 ORDER BY 语义
 * - limit/offset 均为已校验整数，直接拼接字面量，不引入额外占位符
 */
export function buildPageSql(sql: string, limit: number, offset: number, orderBy?: string): string {
  const body = sql.trim().replace(/;+\s*$/, '')
  const safeLimit = Math.max(1, Math.floor(limit))
  const safeOffset = Math.max(0, Math.floor(offset))
  if (orderBy) {
    return `SELECT * FROM (${body}) AS bi_page_src ORDER BY ${orderBy} LIMIT ${safeLimit} OFFSET ${safeOffset}`
  }
  if (sqlHasTrailingLimit(body)) {
    return `SELECT * FROM (${body}) AS bi_page_src LIMIT ${safeLimit} OFFSET ${safeOffset}`
  }
  return `${body} LIMIT ${safeLimit} OFFSET ${safeOffset}`
}

export function configErrorMsg(err: any): string | undefined {
  return process.env.NODE_ENV === 'development' ? err.message : undefined
}

/** 校验计算字段表达式 (供前端编辑器实时校验) */
export function validateCalcExpression(expression: string, fields?: string[]) {
  const compiled = compileExpression(expression)
  if (!compiled.ok) {
    return { valid: false, error: compiled.error }
  }
  if (fields && fields.length > 0) {
    const unknown = (compiled.identifiers || []).filter((id) => !fields.includes(id))
    if (unknown.length > 0) {
      return { valid: false, error: `未知字段: ${unknown.join(', ')}`, unknownFields: unknown }
    }
  }
  return { valid: true, identifiers: compiled.identifiers }
}
