/**
 * ============================================================================
 * 数据集查询执行 Service
 * - previewSql: 临时 SQL 预览
 * - execute: 保存 SQL / 抽取快照 / 文件快照的统一执行入口 (LRU+TTL 缓存)
 * - query: 聚合下推 (GROUP BY 在数据源侧执行)
 * 所有执行路径统一经 executeQuery (只读校验 + 连接池 + 超时)。
 * ============================================================================
 */

import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { executeQuery } from '../../utils/db-pool'
import { datasourceService } from '../datasource/datasource.service'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'
import type { FieldDef, ParamDef, PreviewDatasetInput } from './dataset.dto'
import { getTenantId, ensureTenantScope, getRequestContext } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { buildSqlWhereFromRules, filterRowsByRules } from '../../utils/row-permission'
import {
  assertColumnsAllowed,
  expandDeniedFields,
  filterResultColumns,
} from '../../utils/column-permission'
import { rowPermissionService } from './row-permission.service'
import { columnPermissionService } from './column-permission.service'
import { buildDatasetCacheKey, getDatasetCache, setDatasetCache } from '../../utils/cache'
import {
  aggregateRows,
  assertIdentifier,
  buildAggregateExpression,
  buildAggregateSql,
  clampAggregateLimit,
  metricAlias,
  quoteIdentifier,
  type AggregateSpec,
} from '../../utils/aggregate'
import {
  applyFieldConfig,
  applyLimitToSql,
  applyParamsToSql,
  configErrorMsg,
  normalizeFieldDefs,
  sanitizeLimit,
  validateParams,
  type ParamValues,
} from './dataset-helpers'

export async function previewSql(input: PreviewDatasetInput, userId: number) {
  const cfg = await datasourceService.getDsConfigForQuery(input.datasourceId)

  // P2: 应用参数化查询 (使用 ? 占位符 + values 数组)
  const paramValues = input.params || {}
  const { sql: paramSql, values: paramVals } = applyParamsToSql(input.sql, paramValues)

  const safeLimit = sanitizeLimit(input.limit)
  const sqlBody = paramSql.trim().replace(/;$/, '')
  // 🔑 原 SQL 可能自带 LIMIT；统一走 applyLimitToSql，避免出现双 LIMIT
  const sql = safeLimit !== null ? applyLimitToSql(sqlBody, safeLimit) : sqlBody
  const values = paramVals.length > 0 ? paramVals : undefined

  let rows: any[]
  try {
    rows = await executeQuery(cfg, sql, values, true)
  } catch (err: any) {
    logger.warn({ datasourceId: input.datasourceId, userId, err }, '数据集预览执行失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }

  const columns = rows.length > 0 ? Object.keys(rows[0]) : []
  return {
    columns,
    rows,
    rowCount: rows.length,
  }
}

/**
 * 执行数据集的保存 SQL — 带 LRU+TTL 缓存
 * P2 增强: 支持参数化查询 (params) + 字段配置应用 (fields)
 */
export async function execute(
  id: number,
  limit?: number,
  paramValues?: ParamValues,
  opts?: { bypassExtract?: boolean },
) {
  const ds = await prisma.dataset.findUnique({
    where: { id },
    include: { datasource: true },
  })
  if (!ds) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  if (ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)

  // 🔑 行级权限: 取当前用户对该数据集生效的规则 (SQL / 文件数据集共用)
  //    缓存 key 追加用户维度, 避免不同用户的行级过滤结果互相串用
  const { rules: rowRules, vars: rowVars } = await rowPermissionService.loadEffectiveRowRules(id)
  // 🔑 列级权限: 当前用户不可见的字段 (多规则取并集, 输出前统一剔除)
  const deniedFieldNames = await columnPermissionService.loadEffectiveColumnDeniedFields(id)
  const deniedColumns =
    deniedFieldNames.size > 0
      ? expandDeniedFields([...deniedFieldNames], normalizeFieldDefs(ds.fields))
      : new Set<string>()
  const cacheUserId = getRequestContext()?.userId ?? 0

  const tenantId = getTenantId()

  // ============================================================================
  // 🔑 P2-1 抽取模式: SQL 数据集存在快照时优先读快照, 不访问源库
  //    - 快照存"原始列名 + 原始行", RLS/字段配置每次执行时动态应用
  //    - bypassExtract=true 供「立即抽取」自身使用, 强制回源
  // ============================================================================
  if (ds.type !== 'file' && !opts?.bypassExtract) {
    const extract = await prisma.datasetExtract.findUnique({ where: { datasetId: id } })
    if (extract) {
      // 🔑 快照本身已落库，但每次执行仍要解析整份 rows JSON 并重算 RLS/字段配置。
      //   这里缓存“已应用权限与字段配置”的结果，避免同一看板重复打开时重复解析。
      //   未开启 dataset 缓存时给 60s 短缓存；权限/抽取刷新会主动失效。
      const cacheKey = `${buildDatasetCacheKey(tenantId, id, limit)}:u${cacheUserId}:extract`
      const ttlMs = ds.cacheEnabled ? Math.max(0, ds.cacheTtl ?? 300) * 1000 : 60_000
      if (ttlMs > 0) {
        const cached = await getDatasetCache(cacheKey)
        if (cached) {
          logger.debug({ datasetId: id, limit, cacheKey }, '抽取快照缓存命中')
          return cached
        }
      }

      const rawRows = (Array.isArray(extract.rows) ? (extract.rows as any[]) : []).slice()
      const fieldDefs = Array.isArray(ds.fields) ? (ds.fields as FieldDef[]) : undefined

      // 🔑 行级权限过滤 (在字段配置/计算字段之前, 规则引用原始列名)
      const scopedRows =
        rowRules.length > 0 ? filterRowsByRules(rawRows, rowRules, rowVars) : rawRows
      const transformed = applyFieldConfig(scopedRows, fieldDefs)

      const safeLimit = sanitizeLimit(limit)
      const truncated = safeLimit !== null && transformed.rows.length > safeLimit
      const finalRows = safeLimit !== null ? transformed.rows.slice(0, safeLimit) : transformed.rows
      const columns =
        transformed.columns.length > 0
          ? transformed.columns
          : Array.isArray(extract.columns)
            ? (extract.columns as string[])
            : []

      logger.debug({ datasetId: id, limit, truncated }, '数据集抽取快照命中')
      const result = {
        ...filterResultColumns(
          { columns, rows: finalRows, rowCount: finalRows.length },
          deniedColumns,
        ),
        truncated,
      }
      if (ttlMs > 0) {
        setDatasetCache(cacheKey, result, ttlMs)
      }
      return result
    }
  }

  // ============================================================================
  // 🔑 文件数据集 (type=file): 不走 SQL, 直接读 dataset_data 数据快照
  // ============================================================================
  if (ds.type === 'file') {
    const cacheKey = `${buildDatasetCacheKey(tenantId, id, limit)}:u${cacheUserId}`
    if (ds.cacheEnabled) {
      const cached = await getDatasetCache(cacheKey)
      if (cached) {
        logger.debug({ datasetId: id, limit, cacheKey }, '文件数据集缓存命中')
        return cached
      }
    }

    const data = await prisma.datasetData.findUnique({ where: { datasetId: id } })
    if (!data) {
      throw new BizException(ErrorCode.DATASET_QUERY_FAILED, '文件数据缺失, 请重新上传数据文件')
    }

    const rawRows = (Array.isArray(data.rows) ? (data.rows as any[]) : []).slice()
    const fieldDefs = Array.isArray(ds.fields) ? (ds.fields as FieldDef[]) : undefined

    // 🔑 行级权限过滤 (在字段配置/计算字段之前, 规则引用原始列名)
    const scopedRows = rowRules.length > 0 ? filterRowsByRules(rawRows, rowRules, rowVars) : rawRows
    const transformed = applyFieldConfig(scopedRows, fieldDefs)

    const safeLimit = sanitizeLimit(limit)
    const truncated = safeLimit !== null && transformed.rows.length > safeLimit
    const finalRows = safeLimit !== null ? transformed.rows.slice(0, safeLimit) : transformed.rows

    // 列名兜底: 空数据集时用上传时识别的列定义
    const storedCols = Array.isArray(data.columns)
      ? (data.columns as { name: string }[]).map((c) => c.name)
      : []
    const columns = transformed.columns.length > 0 ? transformed.columns : storedCols

    const result = {
      ...filterResultColumns(
        { columns, rows: finalRows, rowCount: finalRows.length },
        deniedColumns,
      ),
      truncated,
    }

    if (ds.cacheEnabled) {
      const ttlMs = Math.max(0, ds.cacheTtl ?? 300) * 1000
      if (ttlMs > 0) {
        setDatasetCache(cacheKey, result, ttlMs)
        logger.debug({ datasetId: id, limit, truncated, ttlMs }, '文件数据集缓存回填')
      }
    }
    return result
  }

  // P2: 校验必填参数
  const paramDefs = Array.isArray(ds.params) ? (ds.params as ParamDef[]) : []
  validateParams(paramValues, paramDefs)

  // 缓存 key 包含参数值与用户 ID, 不同参数/不同用户走不同缓存
  const cacheKey = `${buildDatasetCacheKey(tenantId, id, limit)}:u${cacheUserId}:${JSON.stringify(paramValues || {})}`

  // 启用缓存且无动态参数 -> 尝试命中
  const hasDynamicParams =
    paramDefs.length > 0 && paramValues && Object.keys(paramValues).length > 0
  if (ds.cacheEnabled && !hasDynamicParams) {
    const cached = await getDatasetCache(cacheKey)
    if (cached) {
      logger.debug({ datasetId: id, limit, cacheKey }, '数据集查询缓存命中')
      return cached
    }
  }

  if (ds.datasourceId === null) {
    throw new BizException(
      ErrorCode.DATASET_QUERY_FAILED,
      'SQL 数据集未关联数据源, 请编辑数据集后重试',
    )
  }
  const cfg = await datasourceService.getDsConfigForQuery(ds.datasourceId)

  // P2: 应用参数化查询 (使用 ? 占位符 + values 数组)
  const { sql: paramSql, values: paramVals } = applyParamsToSql(
    ds.sql,
    paramValues || {},
    paramDefs,
  )

  const safeLimit = sanitizeLimit(limit)
  const sqlBody = paramSql.trim().replace(/;$/, '')

  // 🔑 行级权限: 将原 SQL 包成子查询后追加 WHERE, 列名白名单 + 值参数化
  const rowFilter = rowRules.length > 0 ? buildSqlWhereFromRules(rowRules, rowVars) : null
  const scopedSql = rowFilter
    ? `SELECT * FROM (${sqlBody}) AS bi_rls_src WHERE ${rowFilter.clause}`
    : sqlBody
  const rowValues = rowFilter?.values ?? []
  const allValues = [...paramVals, ...rowValues]

  // 多取 1 行用于判断是否因 limit 被截断
  const finalSql = safeLimit !== null ? applyLimitToSql(scopedSql, safeLimit + 1) : scopedSql
  const values = allValues.length > 0 ? allValues : undefined

  try {
    let rawRows = await executeQuery(cfg, finalSql, values, true)
    const truncated = safeLimit !== null && rawRows.length > safeLimit
    if (truncated) rawRows = rawRows.slice(0, safeLimit)

    // P2: 应用字段配置 (别名/类型转换/计算字段)
    const fieldDefs = Array.isArray(ds.fields) ? (ds.fields as FieldDef[]) : undefined
    const { rows, columns } = applyFieldConfig(rawRows, fieldDefs)

    const result = {
      ...filterResultColumns({ columns, rows, rowCount: rows.length }, deniedColumns),
      truncated,
    }

    // 启用缓存且无动态参数 -> 回填
    if (ds.cacheEnabled && !hasDynamicParams) {
      const ttlMs = Math.max(0, ds.cacheTtl ?? 300) * 1000
      if (ttlMs > 0) {
        setDatasetCache(cacheKey, result, ttlMs)
        logger.debug({ datasetId: id, limit, ttlMs, cacheKey }, '数据集查询缓存回填')
      }
    }

    return result
  } catch (err: any) {
    logger.warn({ datasetId: id, datasourceId: ds.datasourceId, err }, '数据集执行失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }
}

/**
 * 🔑 聚合下推: 在数据源侧完成 GROUP BY, 避免前端拉全量行后采样/客户端聚合失真。
 *   - SQL 数据集 (无抽取快照): 原 SQL 包成子查询, 外层聚合 + RLS/筛选 + 排序 + 分页
 *   - 文件数据集 / 抽取快照: 走 execute 取回已应用 RLS/字段配置的行, 再内存聚合
 */
export async function query(id: number, spec: AggregateSpec, paramValues?: ParamValues) {
  const ds = await prisma.dataset.findUnique({
    where: { id },
    include: { datasource: true },
  })
  if (!ds) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  if (ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)

  if (!Array.isArray(spec.metrics) || spec.metrics.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '至少需要一个聚合指标')
  }

  const limit = clampAggregateLimit(spec.limit)
  const offset = Math.max(0, Math.floor(spec.offset ?? 0))
  const normalizedSpec: AggregateSpec = { ...spec, groupBy: spec.groupBy ?? [], limit, offset }

  const { rules: rowRules, vars: rowVars } = await rowPermissionService.loadEffectiveRowRules(id)

  // 🔑 列级权限: 禁止用不可见字段做分组/指标, 避免通过聚合结果间接泄露
  const deniedFieldNames = await columnPermissionService.loadEffectiveColumnDeniedFields(id)
  const deniedColumns =
    deniedFieldNames.size > 0
      ? expandDeniedFields([...deniedFieldNames], normalizeFieldDefs(ds.fields))
      : new Set<string>()
  assertColumnsAllowed(
    [...(spec.groupBy ?? []), ...spec.metrics.map((m) => m.field)],
    deniedColumns,
  )

  // 文件数据集 / 抽取快照: 不具备 SQL 下推条件, 走内存聚合
  const extract =
    ds.type !== 'file'
      ? await prisma.datasetExtract.findUnique({
          where: { datasetId: id },
          select: { datasetId: true },
        })
      : null

  if (ds.type === 'file' || extract) {
    // execute 已应用行级权限 + 字段配置/计算字段, 此处只做聚合
    const res = await execute(id, undefined, paramValues)
    return aggregateRows(res.rows, normalizedSpec)
  }

  if (ds.datasourceId === null) {
    throw new BizException(
      ErrorCode.DATASET_QUERY_FAILED,
      'SQL 数据集未关联数据源, 请编辑数据集后重试',
    )
  }

  const paramDefs = Array.isArray(ds.params) ? (ds.params as ParamDef[]) : []
  validateParams(paramValues, paramDefs)
  const { sql: paramSql, values: paramVals } = applyParamsToSql(
    ds.sql,
    paramValues || {},
    paramDefs,
  )
  const sqlBody = paramSql.trim().replace(/;$/, '')

  const fieldDefs = normalizeFieldDefs(ds.fields)
  /** 展示列名 → 原始列名 (别名反向映射); 计算字段无法下推 */
  const resolveColumn = (displayName: string): string => {
    assertIdentifier(displayName)
    const def = fieldDefs?.find((f) => (f.alias || f.name) === displayName)
    if (!def) return displayName
    if (def.computed) {
      throw new BizException(
        ErrorCode.PARAM_ERROR,
        `计算字段 "${displayName}" 不支持聚合下推, 请改用文件数据集或抽取模式`,
      )
    }
    return def.name
  }

  const groupBy = (normalizedSpec.groupBy ?? []).map((f) => ({
    output: f,
    column: resolveColumn(f),
  }))
  const metrics = normalizedSpec.metrics.map((m) => ({
    expression: buildAggregateExpression(m.aggregate, m.field ? resolveColumn(m.field) : undefined),
    alias: metricAlias(m),
  }))

  // 🔑 行级权限 + 联动/全局筛选: 均以子查询外层 WHERE 生效, 值全部参数化
  const rls = rowRules.length > 0 ? buildSqlWhereFromRules(rowRules, rowVars) : null
  const filterWhere =
    normalizedSpec.filters && normalizedSpec.filters.length > 0
      ? buildSqlWhereFromRules(
          [{ subjectType: 'all', conditions: normalizedSpec.filters }],
          rowVars,
        )
      : null

  const whereClauses: string[] = []
  if (rls) whereClauses.push(`(${rls.clause})`)
  if (filterWhere) whereClauses.push(`(${filterWhere.clause})`)

  const allowedOrderFields = new Set([
    ...groupBy.map((g) => g.output),
    ...metrics.map((m) => m.alias),
  ])
  let orderBy: string | undefined
  if (normalizedSpec.orderBy) {
    const { field, direction } = normalizedSpec.orderBy
    if (!allowedOrderFields.has(field)) {
      throw new BizException(ErrorCode.PARAM_ERROR, `排序字段不在聚合结果中: ${field}`)
    }
    orderBy = `${quoteIdentifier(field)} ${direction === 'desc' ? 'DESC' : 'ASC'}`
  }

  const cfg = await datasourceService.getDsConfigForQuery(ds.datasourceId)
  const finalSql = buildAggregateSql({
    sourceSql: sqlBody,
    groupBy,
    metrics,
    whereClauses,
    orderBy,
    // 多取 1 组用于判断结果是否被截断
    limit: limit + 1,
    offset,
  })
  // ? 占位符顺序必须与 SQL 文本顺序一致: 数据集参数 → RLS → 筛选 → LIMIT/OFFSET
  const values = [
    ...paramVals,
    ...(rls?.values ?? []),
    ...(filterWhere?.values ?? []),
    limit + 1,
    offset,
  ]

  try {
    const rawRows = await executeQuery(cfg, finalSql, values, true)
    const truncated = rawRows.length > limit
    const rows = truncated ? rawRows.slice(0, limit) : rawRows
    const columns = [...groupBy.map((g) => g.output), ...metrics.map((m) => m.alias)]
    return { columns, rows, rowCount: rows.length, truncated }
  } catch (err: any) {
    logger.warn({ datasetId: id, datasourceId: ds.datasourceId, err }, '数据集聚合查询失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }
}
