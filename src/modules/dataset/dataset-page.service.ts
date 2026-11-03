/**
 * ============================================================================
 * 数据集服务端分页 Service
 * - 表格组件不再一次性拉取全量行后在前端分页，改为按 offset/limit 取页
 * - SQL 数据集: 在数据源侧执行 `LIMIT/OFFSET`，支持按展示列排序
 * - 文件数据集 / 抽取快照: 物化结果按用户+参数短缓存 60s，再在内存中排序/切片
 * - 与 execute/query 共用 RLS、列级权限与字段配置语义
 * ============================================================================
 */

import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { executeQuery } from '../../utils/db-pool'
import { datasourceService } from '../datasource/datasource.service'
import logger from '../../utils/logger'
import type { FieldDef, ParamDef } from './dataset.dto'
import { getTenantId, ensureTenantScope, getRequestContext } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { buildSqlWhereFromRules, filterRowsByRules, type RowCondition, type RowVars } from '../../utils/row-permission'
import { expandDeniedFields, filterResultColumns } from '../../utils/column-permission'
import { rowPermissionService } from './row-permission.service'
import { columnPermissionService } from './column-permission.service'
import { buildDatasetCacheKey, getDatasetCache, setDatasetCache } from '../../utils/cache'
import { quoteIdentifier } from '../../utils/aggregate'
import {
  applyFieldConfig,
  applyParamsToSql,
  buildPageSql,
  configErrorMsg,
  normalizeFieldDefs,
  validateParams,
  type ParamValues,
} from './dataset-helpers'

/** 默认页大小 */
export const DEFAULT_PAGE_SIZE = 200
/** 单页硬上限，避免分页接口被当成全量导出 */
export const MAX_PAGE_SIZE = 1000
/** 文件/抽取快照单次最多参与分页的原始行数 */
const MAX_MATERIALIZED_ROWS = 100000
/** 分页基表短缓存：仅本机 L1，权限/数据变更会主动失效 */
const PAGE_BASE_TTL_MS = 60_000

export interface DatasetPageOptions {
  offset?: number
  limit?: number
  params?: ParamValues
  /** 排序字段（展示名/别名或原始列名） */
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  /** 与聚合查询一致的联动/全局筛选条件 (字段使用展示名) */
  filters?: RowCondition[]
  /** SQL 数据集是否额外执行 COUNT(*) 返回总行数（默认不查，避免每页都扫全表） */
  withTotal?: boolean
}

export interface DatasetPageResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  offset: number
  limit: number
  hasMore: boolean
  total?: number
  truncated: boolean
}

export function clampPageSize(limit?: number): number {
  const n = typeof limit === 'number' ? limit : parseInt(String(limit ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PAGE_SIZE
  return Math.min(Math.floor(n), MAX_PAGE_SIZE)
}

export function normalizePageOffset(offset?: number): number {
  const n = typeof offset === 'number' ? offset : parseInt(String(offset ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(n)
}

/** 展示列名 → 原始列名；计算字段/非法标识符/被隐藏字段不参与服务端排序 */
function resolveSortColumn(
  sortBy: string | undefined,
  fieldDefs: FieldDef[] | undefined,
  deniedColumns: Set<string>,
): { display: string; raw: string } | null {
  const input = String(sortBy ?? '').trim()
  if (!input) return null
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]+$/.test(input)) return null

  const def = fieldDefs?.find((f) => (f.alias || f.name) === input || f.name === input)
  if (def?.computed) return null

  const raw = def?.name ?? input
  const display = def?.alias || def?.name || input
  if (deniedColumns.has(display) || deniedColumns.has(raw)) return null
  return { display, raw }
}

/**
 * 联动/全局筛选字段是「展示名」，SQL 下推前需映射回原始列名。
 * 计算字段无法下推；引用被隐藏字段时直接拒绝，避免通过过滤结果推断敏感值。
 */
function mapFilterConditions(
  filters: RowCondition[] | undefined,
  fieldDefs: FieldDef[] | undefined,
  deniedColumns: Set<string>,
): RowCondition[] {
  if (!filters || filters.length === 0) return []
  return filters.map((c) => {
    const def = fieldDefs?.find((f) => (f.alias || f.name) === c.field || f.name === c.field)
    if (def?.computed) {
      throw new BizException(
        ErrorCode.PARAM_ERROR,
        `计算字段 "${c.field}" 不支持服务端分页筛选`,
      )
    }
    const raw = def?.name ?? c.field
    if (deniedColumns.has(c.field) || deniedColumns.has(raw)) {
      throw new BizException(ErrorCode.PARAM_ERROR, `字段 "${c.field}" 已被列级权限隐藏`)
    }
    return { ...c, field: raw }
  })
}

/** 内存排序：数值按大小，其余按中文/数字感知的字符串比较 */
function sortRows<T extends Record<string, unknown>>(
  rows: T[],
  field: string,
  direction: 'asc' | 'desc',
): T[] {
  const factor = direction === 'desc' ? -1 : 1
  return rows.slice().sort((a, b) => {
    const av = a[field]
    const bv = b[field]
    if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1
    if (bv === null || bv === undefined) return -1

    const an = Number(av)
    const bn = Number(bv)
    if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * factor

    return String(av).localeCompare(String(bv), 'zh-CN', { numeric: true }) * factor
  })
}

interface MaterializedBase {
  columns: string[]
  rows: Record<string, unknown>[]
  rawRowCount: number
}

/**
 * 加载文件数据集 / 抽取快照的「已应用 RLS + 字段配置」结果。
 * 分页同一基表会被连续读取，按用户+参数缓存 60s，避免每页都重新解析整份 rows JSON。
 */
async function loadMaterializedBase(args: {
  datasetId: number
  tenantId: number
  cacheUserId: number
  params: ParamValues
  fieldDefs: FieldDef[] | undefined
  rowRules: Awaited<ReturnType<typeof rowPermissionService.loadEffectiveRowRules>>['rules']
  rowVars: RowVars
  cachedTtlMs: number
  storedColumns: string[]
  rawRows: unknown[]
}): Promise<MaterializedBase> {
  // 第三个参数是分页哨兵 (-1)，与 execute/query 的 limit key 区分
  const cacheKey = `${buildDatasetCacheKey(args.tenantId, args.datasetId, -1)}:u${args.cacheUserId}:${JSON.stringify(args.params)}:base`
  const cached = await getDatasetCache(cacheKey)
  if (cached) {
    return {
      columns: cached.columns,
      rows: cached.rows as Record<string, unknown>[],
      rawRowCount: cached.rowCount,
    }
  }

  const fullRows = Array.isArray(args.rawRows)
    ? (args.rawRows as Record<string, unknown>[])
    : []
  const truncatedSource = fullRows.length > MAX_MATERIALIZED_ROWS
  const rawRows = truncatedSource ? fullRows.slice(0, MAX_MATERIALIZED_ROWS) : fullRows
  const scopedRows =
    args.rowRules.length > 0
      ? filterRowsByRules(rawRows, args.rowRules, args.rowVars)
      : rawRows
  const transformed = applyFieldConfig(scopedRows, args.fieldDefs)
  const columns =
    transformed.columns.length > 0 ? transformed.columns : args.storedColumns

  const base: MaterializedBase = {
    columns,
    rows: transformed.rows,
    rawRowCount: fullRows.length,
  }

  if (args.cachedTtlMs > 0) {
    setDatasetCache(
      cacheKey,
      { columns, rows: base.rows, rowCount: base.rawRowCount },
      args.cachedTtlMs,
      { localOnly: true },
    )
  }
  return base
}

/** SQL 数据集 COUNT(*)：可选、带短缓存；失败不影响分页主体 */
async function countSqlRows(
  cfg: Awaited<ReturnType<typeof datasourceService.getDsConfigForQuery>>,
  scopedSql: string,
  values: unknown[] | undefined,
  cacheKey: string,
): Promise<number | undefined> {
  const cached = await getDatasetCache(cacheKey)
  const cachedTotal = cached?.rows?.[0]?.total
  if (cachedTotal !== undefined) return Number(cachedTotal)

  try {
    const rows = await executeQuery(
      cfg,
      `SELECT COUNT(*) AS total FROM (${scopedSql}) AS bi_count_src`,
      values,
      true,
    )
    const total = Number(rows?.[0]?.total ?? 0)
    setDatasetCache(
      cacheKey,
      { columns: ['total'], rows: [{ total }], rowCount: 1 },
      PAGE_BASE_TTL_MS,
      { localOnly: true },
    )
    return Number.isFinite(total) ? total : undefined
  } catch (err: any) {
    logger.warn({ err }, '数据集分页统计总行数失败，跳过 total')
    return undefined
  }
}

export async function fetchPage(
  id: number,
  opts: DatasetPageOptions = {},
): Promise<DatasetPageResult> {
  const ds = await prisma.dataset.findUnique({
    where: { id },
    include: { datasource: true },
  })
  if (!ds || ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)

  const tenantId = getTenantId()
  const cacheUserId = getRequestContext()?.userId ?? 0
  const limit = clampPageSize(opts.limit)
  const offset = normalizePageOffset(opts.offset)
  const params = opts.params ?? {}
  const fieldDefs = normalizeFieldDefs(ds.fields)
  const direction = opts.sortOrder === 'desc' ? 'desc' : 'asc'

  const { rules: rowRules, vars: rowVars } = await rowPermissionService.loadEffectiveRowRules(id)
  const deniedFieldNames = await columnPermissionService.loadEffectiveColumnDeniedFields(id)
  const deniedColumns =
    deniedFieldNames.size > 0
      ? expandDeniedFields([...deniedFieldNames], fieldDefs)
      : new Set<string>()
  const sort = resolveSortColumn(opts.sortBy, fieldDefs, deniedColumns)

  // ==========================================================================
  // 文件数据集 / 抽取快照：物化行 → 排序 → 切片
  // ==========================================================================
  const extract =
    ds.type !== 'file'
      ? await prisma.datasetExtract.findUnique({ where: { datasetId: id } })
      : null

  if (ds.type === 'file' || extract) {
    let rawRows: unknown[] = []
    let storedColumns: string[] = []

    if (extract) {
      rawRows = Array.isArray(extract.rows) ? (extract.rows as unknown[]) : []
      storedColumns = Array.isArray(extract.columns) ? (extract.columns as string[]) : []
    } else {
      const data = await prisma.datasetData.findUnique({ where: { datasetId: id } })
      if (!data) {
        throw new BizException(
          ErrorCode.DATASET_QUERY_FAILED,
          '文件数据缺失, 请重新上传数据文件',
        )
      }
      rawRows = Array.isArray(data.rows) ? (data.rows as unknown[]) : []
      const cols = Array.isArray(data.columns)
        ? (data.columns as { name: string }[]).map((c) => c.name)
        : []
      storedColumns = cols
    }

    const configuredTtl = ds.cacheEnabled ? Math.max(0, ds.cacheTtl ?? 300) * 1000 : 0
    const base = await loadMaterializedBase({
      datasetId: id,
      tenantId,
      cacheUserId,
      params,
      fieldDefs,
      rowRules,
      rowVars,
      cachedTtlMs: Math.max(PAGE_BASE_TTL_MS, configuredTtl),
      storedColumns,
      rawRows,
    })

    // 联动/全局筛选使用展示名，作用在已应用字段配置的行上
    const filteredRows =
      opts.filters && opts.filters.length > 0
        ? filterRowsByRules(
            base.rows,
            [{ subjectType: 'all', conditions: opts.filters }],
            rowVars,
          )
        : base.rows
    const orderedRows =
      sort !== null ? sortRows(filteredRows, sort.display, direction) : filteredRows
    const pageRows = orderedRows.slice(offset, offset + limit)
    const result = filterResultColumns(
      { columns: base.columns, rows: pageRows, rowCount: pageRows.length },
      deniedColumns,
    )

    return {
      ...result,
      offset,
      limit,
      hasMore: offset + pageRows.length < filteredRows.length,
      total: filteredRows.length,
      truncated: base.rawRowCount > MAX_MATERIALIZED_ROWS,
    }
  }

  // ==========================================================================
  // SQL 数据集：数据源侧 LIMIT/OFFSET
  // ==========================================================================
  if (ds.datasourceId === null) {
    throw new BizException(
      ErrorCode.DATASET_QUERY_FAILED,
      'SQL 数据集未关联数据源, 请编辑数据集后重试',
    )
  }

  const paramDefs = Array.isArray(ds.params) ? (ds.params as ParamDef[]) : []
  validateParams(params, paramDefs)
  const { sql: paramSql, values: paramVals } = applyParamsToSql(ds.sql, params, paramDefs)
  const sqlBody = paramSql.trim().replace(/;$/, '')

  const rls = rowRules.length > 0 ? buildSqlWhereFromRules(rowRules, rowVars) : null
  const mappedFilters = mapFilterConditions(opts.filters, fieldDefs, deniedColumns)
  const filterWhere =
    mappedFilters.length > 0
      ? buildSqlWhereFromRules([{ subjectType: 'all', conditions: mappedFilters }], rowVars)
      : null

  const whereClauses: string[] = []
  if (rls) whereClauses.push(`(${rls.clause})`)
  if (filterWhere) whereClauses.push(`(${filterWhere.clause})`)
  const scopedSql =
    whereClauses.length > 0
      ? `SELECT * FROM (${sqlBody}) AS bi_rls_src WHERE ${whereClauses.join(' AND ')}`
      : sqlBody
  // 占位符顺序与 SQL 文本一致: 数据集参数 → RLS → 联动筛选
  const values = [...paramVals, ...(rls?.values ?? []), ...(filterWhere?.values ?? [])]
  const orderBy = sort
    ? `${quoteIdentifier(sort.raw)} ${direction === 'desc' ? 'DESC' : 'ASC'}`
    : undefined

  // 多取 1 行用于判断是否还有下一页
  const pageSql = buildPageSql(scopedSql, limit + 1, offset, orderBy)
  const cfg = await datasourceService.getDsConfigForQuery(ds.datasourceId)

  try {
    const rawRows = await executeQuery(
      cfg,
      pageSql,
      values.length > 0 ? values : undefined,
      true,
    )
    const hasMore = rawRows.length > limit
    const pageRawRows = hasMore ? rawRows.slice(0, limit) : rawRows
    const transformed = applyFieldConfig(pageRawRows, fieldDefs)
    const result = filterResultColumns(
      {
        columns: transformed.columns,
        rows: transformed.rows,
        rowCount: transformed.rows.length,
      },
      deniedColumns,
    )

    let total: number | undefined
    if (opts.withTotal) {
      const countKey = `${buildDatasetCacheKey(tenantId, id, -1)}:u${cacheUserId}:${JSON.stringify(params)}:total`
      total = await countSqlRows(cfg, scopedSql, values.length > 0 ? values : undefined, countKey)
    }

    return {
      ...result,
      offset,
      limit,
      hasMore,
      total,
      truncated: false,
    }
  } catch (err: any) {
    logger.warn({ datasetId: id, datasourceId: ds.datasourceId, err }, '数据集分页查询失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }
}

export const datasetPageService = { fetchPage }
