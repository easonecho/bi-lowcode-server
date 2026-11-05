/**
 * ============================================================================
 * 数据集筛选候选值 Service
 * - 给「筛选器」组件提供去重后的候选值, 避免前端写死选项或先拉全量行再 distinct
 * - SQL 数据集在数据源侧执行 SELECT DISTINCT; 文件/抽取快照复用分页物化基表
 * - 全程复用租户/数据范围、行级权限(RLS)、列级权限与字段别名语义
 * - 非敏感短缓存: 数据集/权限规则变更时随数据集缓存一起失效
 * ============================================================================
 */

import crypto from 'crypto'
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { executeQuery } from '../../utils/db-pool'
import logger from '../../utils/logger'
import { getTenantId, getRequestContext, getUserCacheSuffix } from '../../utils/request-context'
import { buildSqlWhereFromRules } from '../../utils/row-permission'
import { expandDeniedFields } from '../../utils/column-permission'
import { assertIdentifier, quoteIdentifier } from '../../utils/aggregate'
import { buildMetaKey, cachedMetadata } from '../../utils/metadata-cache'
import { datasourceService } from '../datasource/datasource.service'
import { rowPermissionService } from './row-permission.service'
import { columnPermissionService } from './column-permission.service'
import { loadDatasetMeta } from './dataset-metadata.service'
import {
  DISTINCT_DEFAULT_LIMIT,
  DISTINCT_MAX_LIMIT,
  applyParamsToSql,
  configErrorMsg,
  normalizeFieldDefs,
  validateParams,
  type ParamValues,
} from './dataset-helpers'
import { loadMaterializedBase, MAX_MATERIALIZED_ROWS } from './dataset-page.service'
import type { FieldDef } from './dataset.dto'

/** 筛选候选值缓存时间: 数据/权限变更路径会主动失效, 此处只作兜底 */
const DISTINCT_CACHE_TTL_MS = 5 * 60 * 1000

export interface DatasetDistinctOptions {
  field: string
  limit?: number
  /** 关键字模糊匹配 (大小写不敏感, 仅匹配字符串化后的值) */
  search?: string
  params?: ParamValues
}

export interface DatasetDistinctResult {
  /** 实际使用的展示字段名 (别名优先) */
  field: string
  values: unknown[]
  /** 因数量上限或物化行数上限被截断 */
  truncated: boolean
}

export interface ResolvedDistinctField {
  display: string
  raw: string
  computed: boolean
}

/** 候选值数量: 默认 200, 硬上限 500 */
export function clampDistinctLimit(limit?: number): number {
  const n = typeof limit === 'number' ? limit : parseInt(String(limit ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return DISTINCT_DEFAULT_LIMIT
  return Math.min(Math.floor(n), DISTINCT_MAX_LIMIT)
}

/**
 * 展示字段 → 原始列名。
 * 计算字段在 SQL 数据集无法下推; 文件/抽取快照已在物化基表中算好, 可以筛选。
 */
export function resolveDistinctField(
  input: string,
  fieldDefs: FieldDef[] | undefined,
  deniedColumns: Set<string>,
): ResolvedDistinctField {
  const field = String(input ?? '').trim()
  assertIdentifier(field, '筛选字段')

  const def = fieldDefs?.find((f) => (f.alias || f.name) === field || f.name === field)
  if (def && def.visible === false) {
    throw new BizException(ErrorCode.PARAM_ERROR, `字段 "${field}" 已被隐藏`)
  }

  const display = def?.alias || def?.name || field
  const raw = def?.name ?? field
  if (deniedColumns.has(field) || deniedColumns.has(display) || deniedColumns.has(raw)) {
    throw new BizException(ErrorCode.PARAM_ERROR, `字段 "${field}" 已被列级权限隐藏`)
  }
  return { display, raw, computed: Boolean(def?.computed) }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`)
}

/**
 * 生成 SQL 数据集候选值查询。
 * scopedSql 由调用方先套上数据集参数与 RLS, 这里只追加 DISTINCT/搜索/LIMIT。
 */
export function buildDistinctSql(args: {
  scopedSql: string
  rawField: string
  limit: number
  search?: string
}): { sql: string; values: unknown[] } {
  const col = quoteIdentifier(args.rawField)
  const where: string[] = [`${col} IS NOT NULL`]
  const values: unknown[] = []

  if (args.search) {
    where.push(`CAST(${col} AS CHAR) LIKE ?`)
    values.push(`%${escapeLike(args.search)}%`)
  }

  const limit = Math.max(1, Math.floor(args.limit))
  const sql =
    `SELECT DISTINCT ${col} AS \`value\` ` +
    `FROM (${args.scopedSql}) AS \`bi_distinct_src\` ` +
    `WHERE ${where.join(' AND ')} ` +
    `ORDER BY \`value\` ASC LIMIT ${limit + 1}`

  return { sql, values }
}

/** 内存路径: 去重/搜索/排序/截断 (SQL 路径也复用, 保证返回语义一致) */
export function normalizeDistinctValues(
  input: unknown[],
  opts: { limit: number; search?: string },
): { values: unknown[]; truncated: boolean } {
  const search = (opts.search ?? '').trim().toLowerCase()
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
  const unique = new Map<string, unknown>()

  for (const value of input) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string' && value.trim() === '') continue
    if (search && !String(value).toLowerCase().includes(search)) continue
    const key = String(value)
    if (!unique.has(key)) unique.set(key, value)
  }

  const values = [...unique.values()].sort((a, b) => collator.compare(String(a), String(b)))
  const truncated = values.length > opts.limit
  return {
    values: truncated ? values.slice(0, opts.limit) : values,
    truncated,
  }
}

/**
 * 文件/抽取数据集的级联筛选:
 * 将 params 中与展示列同名的值按等值过滤 (多选以逗号分隔), 用于父筛选器缩小子筛选器候选值。
 * SQL 数据集由 SQL 占位符自行处理, 不走这里。
 */
export function filterMaterializedRowsByParams(
  rows: Record<string, unknown>[],
  columns: string[],
  params?: ParamValues,
): Record<string, unknown>[] {
  if (!params) return rows
  const entries = Object.entries(params).filter(
    ([key, val]) => val !== null && val !== undefined && val !== '' && columns.includes(key),
  )
  if (entries.length === 0) return rows
  return rows.filter((row) =>
    entries.every(([key, val]) => {
      const allowed = String(val)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const actual = row[key]
      return actual !== null && actual !== undefined && allowed.includes(String(actual))
    }),
  )
}

/** 文件数据集 / 抽取快照的候选值 */
async function distinctFromMaterialized(args: {
  datasetId: number
  tenantId: number
  cacheUser: string
  params: ParamValues
  fieldDefs: FieldDef[] | undefined
  displayField: string
  limit: number
  search?: string
  rowRules: Awaited<ReturnType<typeof rowPermissionService.loadEffectiveRowRules>>['rules']
  rowVars: Awaited<ReturnType<typeof rowPermissionService.loadEffectiveRowRules>>['vars']
  extract: { rows: unknown; columns: unknown } | null
  cacheEnabled: boolean
  cacheTtl?: number | null
}): Promise<DatasetDistinctResult> {
  let rawRows: unknown[] = []
  let storedColumns: string[] = []

  if (args.extract) {
    rawRows = Array.isArray(args.extract.rows) ? (args.extract.rows as unknown[]) : []
    storedColumns = Array.isArray(args.extract.columns) ? (args.extract.columns as string[]) : []
  } else {
    const data = await prisma.datasetData.findUnique({ where: { datasetId: args.datasetId } })
    if (!data) {
      throw new BizException(ErrorCode.DATASET_QUERY_FAILED, '文件数据缺失, 请重新上传数据文件')
    }
    rawRows = Array.isArray(data.rows) ? (data.rows as unknown[]) : []
    const cols = Array.isArray(data.columns)
      ? (data.columns as { name: string }[]).map((c) => c.name)
      : []
    storedColumns = cols
  }

  const configuredTtl = args.cacheEnabled ? Math.max(0, args.cacheTtl ?? 300) * 1000 : 0
  const base = await loadMaterializedBase({
    datasetId: args.datasetId,
    tenantId: args.tenantId,
    cacheUser: args.cacheUser,
    params: args.params,
    fieldDefs: args.fieldDefs,
    rowRules: args.rowRules,
    rowVars: args.rowVars,
    cachedTtlMs: Math.max(60_000, configuredTtl),
    storedColumns,
    rawRows,
  })

  const cascadedRows = filterMaterializedRowsByParams(base.rows, base.columns, args.params)
  const normalized = normalizeDistinctValues(
    cascadedRows.map((row) => row[args.displayField]),
    { limit: args.limit, search: args.search },
  )
  return {
    field: args.displayField,
    values: normalized.values,
    truncated: normalized.truncated || base.rawRowCount > MAX_MATERIALIZED_ROWS,
  }
}

/** SQL 数据集候选值 (数据源侧 DISTINCT) */
async function distinctFromSql(args: {
  dataset: Awaited<ReturnType<typeof loadDatasetMeta>>
  field: ResolvedDistinctField
  limit: number
  search?: string
  params: ParamValues
  rowRules: Awaited<ReturnType<typeof rowPermissionService.loadEffectiveRowRules>>['rules']
  rowVars: Awaited<ReturnType<typeof rowPermissionService.loadEffectiveRowRules>>['vars']
}): Promise<DatasetDistinctResult> {
  if (args.field.computed) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `计算字段 "${args.field.display}" 暂不支持 SQL 数据集筛选`,
    )
  }
  if (args.dataset.datasourceId === null) {
    throw new BizException(
      ErrorCode.DATASET_QUERY_FAILED,
      'SQL 数据集未关联数据源, 请编辑数据集后重试',
    )
  }

  const paramDefs = Array.isArray(args.dataset.params) ? (args.dataset.params as any[]) : []
  validateParams(args.params, paramDefs)
  const { sql: paramSql, values: paramVals } = applyParamsToSql(
    args.dataset.sql,
    args.params,
    paramDefs,
  )
  const sqlBody = paramSql.trim().replace(/;$/, '')
  const rls = args.rowRules.length > 0 ? buildSqlWhereFromRules(args.rowRules, args.rowVars) : null
  const scopedSql = rls ? `SELECT * FROM (${sqlBody}) AS bi_rls_src WHERE (${rls.clause})` : sqlBody

  const built = buildDistinctSql({
    scopedSql,
    rawField: args.field.raw,
    limit: args.limit,
    search: args.search,
  })
  // 占位符顺序与 SQL 文本一致: 数据集参数 → RLS → 搜索关键字
  const values = [...paramVals, ...(rls?.values ?? []), ...built.values]

  const cfg = await datasourceService.getDsConfigForQuery(args.dataset.datasourceId)
  try {
    const rows = await executeQuery<Record<string, unknown>>(
      cfg,
      built.sql,
      values.length > 0 ? values : undefined,
      true,
    )
    const normalized = normalizeDistinctValues(
      rows.map((row) => row.value),
      { limit: args.limit, search: args.search },
    )
    return {
      field: args.field.display,
      values: normalized.values,
      // SQL 多取 1 行用于判断是否还有更多候选值
      truncated: rows.length > args.limit || normalized.truncated,
    }
  } catch (err: any) {
    logger.warn(
      { datasetId: args.dataset.id, datasourceId: args.dataset.datasourceId, err },
      '筛选候选值查询失败',
    )
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }
}

/**
 * 查询筛选候选值
 */
export async function distinctValues(
  datasetId: number,
  opts: DatasetDistinctOptions,
): Promise<DatasetDistinctResult> {
  const ds = await loadDatasetMeta(datasetId)
  const tenantId = getTenantId()
  const ctx = getRequestContext()
  const userId = ctx?.userId ?? 0
  const roleIds = ctx?.roleIds && ctx.roleIds.length > 0 ? ctx.roleIds : [ctx?.roleId ?? 0]
  const cacheUser = getUserCacheSuffix()
  const params = opts.params ?? {}
  const limit = clampDistinctLimit(opts.limit)
  const search = String(opts.search ?? '')
    .trim()
    .slice(0, 100)

  const fieldDefs = normalizeFieldDefs(ds.fields)
  const { rules: rowRules, vars: rowVars } =
    await rowPermissionService.loadEffectiveRowRules(datasetId)
  const deniedFieldNames = await columnPermissionService.loadEffectiveColumnDeniedFields(datasetId)
  const deniedColumns =
    deniedFieldNames.size > 0
      ? expandDeniedFields([...deniedFieldNames], fieldDefs)
      : new Set<string>()

  const field = resolveDistinctField(opts.field, fieldDefs, deniedColumns)

  const cacheKey = buildMetaKey(
    'ds',
    tenantId,
    datasetId,
    'distinct',
    userId,
    roleIds.join('_'),
    crypto
      .createHash('sha1')
      .update(JSON.stringify({ field, limit, params }))
      .digest('hex')
      .slice(0, 16),
  )

  const load = async (): Promise<DatasetDistinctResult> => {
    const extract =
      ds.type !== 'file' ? await prisma.datasetExtract.findUnique({ where: { datasetId } }) : null

    if (ds.type === 'file' || extract) {
      return distinctFromMaterialized({
        datasetId,
        tenantId,
        cacheUser,
        params,
        fieldDefs,
        displayField: field.display,
        limit,
        search,
        rowRules,
        rowVars,
        extract,
        cacheEnabled: Boolean(ds.cacheEnabled),
        cacheTtl: ds.cacheTtl,
      })
    }

    return distinctFromSql({ dataset: ds, field, limit, search, params, rowRules, rowVars })
  }

  // 搜索关键字组合爆炸, 只缓存无搜索的初始候选值
  if (search) return load()
  return cachedMetadata(cacheKey, load, DISTINCT_CACHE_TTL_MS)
}

export const datasetDistinctService = {
  distinctValues,
}
