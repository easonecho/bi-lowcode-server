/**
 * ============================================================================
 * 数据集模块 Service
 * P0 修复: 所有执行 SQL 的路径统一经 executeQuery(带只读校验+连接池+超时)
 * P1 修复: 删除时用事务检查关联图表
 * P2 增强:
 *   - 参数化查询: SQL 中 {{paramName}} 占位符, 执行时用参数值替换 (防注入)
 *   - 字段管理: fields 配置支持别名映射、类型转换
 *   - 计算字段: computed + expression 定义虚拟字段 (安全表达式引擎求值)
 * P0 增强 (文件数据集):
 *   - type=file 的数据集: Excel(.xlsx)/CSV 上传解析, 数据存 dataset_data 表
 *   - execute 分支: 文件数据集不走 SQL, 直接读数据快照 → 字段配置 → 缓存
 *   - 上传/替换数据/表达式校验接口 (见 routes)
 * ============================================================================
 */

import path from 'path'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { prismaTransaction } from '../../utils/base-service'
import { executeQuery } from '../../utils/db-pool'
import { datasourceService } from '../datasource/datasource.service'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'
import { parseTabularFile } from '../../utils/tabular-file'
import { compileExpression, createFieldEvaluator } from '../../utils/expression'
import {
  CreateDatasetInput,
  UpdateDatasetInput,
  PreviewDatasetInput,
  type FieldDef,
  type ParamDef,
} from './dataset.dto'
import { getTenantId, ensureTenantScope, getRequestContext } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { buildSqlWhereFromRules, filterRowsByRules } from '../../utils/row-permission'
import {
  assertColumnsAllowed,
  expandDeniedFields,
  filterResultColumns,
} from '../../utils/column-permission'
import { rowPermissionService } from './row-permission.service'
import { columnPermissionService } from './column-permission.service'
import {
  buildDatasetCacheKey,
  getDatasetCache,
  invalidateDatasetCache,
  setDatasetCache,
} from '../../utils/cache'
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

// 文件数据集限制
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024 // 10MB
const MAX_FILE_ROWS = 50000
const MAX_FILE_COLS = 200
const ALLOWED_FILE_EXTS = ['.xlsx', '.csv']

/** 抽取模式单次最大行数 (防止快照过大) */
const MAX_EXTRACT_ROWS = 100000

function stripVO(ds: any) {
  return ds
}

// ============================================================================
// P2: 参数化查询 - 将 SQL 中的 {{paramName}} 替换为安全值
// ============================================================================
interface ParamValues {
  [key: string]: any
}

/**
 * 将 SQL 中的 {{paramName}} 替换为参数值
 * - 数字类型: 直接替换为数字
 * - 字符串类型: 转义单引号后用引号包裹
 * - 日期类型: 转义后用引号包裹
 * - 未提供值: 使用参数默认值, 无默认值时返回 NULL
 */
function applyParamsToSql(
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
function validateParams(paramValues: ParamValues | undefined, paramDefs?: ParamDef[]) {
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

// ============================================================================
// P2: 字段管理 - 应用字段配置到查询结果
// ============================================================================

/**
 * 对查询结果行应用字段配置
 * - 别名映射: row[name] -> row[alias]
 * - 类型转换: 将值转为指定类型
 * - 计算字段: 基于 expression 添加虚拟字段 (安全表达式引擎, 编译一次逐行求值)
 */
function applyFieldConfig(rows: any[], fieldDefs?: FieldDef[]): { rows: any[]; columns: string[] } {
  if (!fieldDefs || !Array.isArray(fieldDefs) || fieldDefs.length === 0) {
    const columns = rows.length > 0 ? Object.keys(rows[0]) : []
    return { rows, columns }
  }

  const visibleFields = fieldDefs.filter((f) => f.visible !== false)
  const computedFields = fieldDefs.filter((f) => f.computed && f.expression)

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
    for (const f of visibleFields) {
      if (f.computed) continue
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
    if (rows.length > 0) {
      const originalKeys = Object.keys(row)
      for (const key of originalKeys) {
        if (
          !Object.prototype.hasOwnProperty.call(newRow, key) &&
          !fieldDefs.find((f) => f.name === key || f.alias === key)
        ) {
          newRow[key] = row[key]
        }
      }
    }

    return newRow
  })

  // 构建列名 (别名优先)
  const columns = visibleFields
    .filter((f) => !f.computed)
    .map((f) => f.alias || f.name)
    .concat(computedFields.map((f) => f.alias || f.name))

  // 合并原始列
  if (rows.length > 0) {
    const originalKeys = Object.keys(rows[0])
    for (const key of originalKeys) {
      if (!columns.includes(key) && !fieldDefs.find((f) => f.name === key || f.alias === key)) {
        columns.push(key)
      }
    }
  }

  return { rows: transformedRows, columns }
}

/** 类型转换 */
function convertType(val: any, type?: string): any {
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
function validateComputedExpressions(fieldDefs?: FieldDef[]): void {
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

// ============================================================================
// CRUD
// ============================================================================

export async function list(q: {
  page?: number
  pageSize?: number
  keyword?: string
  datasourceId?: number
}) {
  const { page, pageSize, skip, take } = (await import('../../utils/paginate')).parsePagination(q)

  const where: any = {}
  if (q.keyword) {
    where.OR = [{ name: { contains: q.keyword } }, { description: { contains: q.keyword } }]
  }
  if (q.datasourceId) where.datasourceId = q.datasourceId
  where.deleted = false
  where.tenantId = getTenantId()
  Object.assign(where, await buildDataScopeWhere())

  const mod = await import('../../utils/paginate')
  const result = await mod.paginate(prisma.dataset as any, {
    where,
    include: {
      datasource: { select: { id: true, name: true, type: true } },
      creator: { select: { id: true, username: true, nickname: true } },
      _count: { select: { charts: true } },
    },
    page,
    pageSize,
    skip,
    take,
  })

  return result
}

export async function getById(id: number) {
  const ds = await prisma.dataset.findUnique({
    where: { id },
    include: {
      datasource: { select: { id: true, name: true, type: true } },
      creator: { select: { id: true, username: true, nickname: true } },
      _count: { select: { charts: true } },
      // 文件数据集附带上传文件摘要 (不含 rows/columns 大字段)
      fileData: {
        select: { fileName: true, fileSize: true, rowCount: true, updatedAt: true },
      },
      // 抽取模式快照摘要 (不含 rows 大字段)
      extract: {
        select: { rowCount: true, lastExtractAt: true },
      },
    },
  })
  if (!ds) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  if (ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)
  return stripVO(ds)
}

export async function create(input: CreateDatasetInput, creatorId: number) {
  // 计算字段表达式编译期校验
  validateComputedExpressions(input.fields)
  const tenantId = getTenantId()
  const record = await prisma.dataset.create({
    data: {
      name: input.name,
      description: input.description,
      datasourceId: input.datasourceId,
      sql: input.sql,
      fields: input.fields as any,
      params: input.params as any,
      cacheEnabled: input.cacheEnabled,
      cacheTtl: input.cacheTtl,
      creatorId,
      createBy: 'system',
      tenantId,
    },
  })
  logger.info({ id: record.id }, '创建数据集')
  return stripVO(record)
}

export async function update(id: number, input: UpdateDatasetInput) {
  const tenantId = getTenantId()
  await getById(id)

  // 计算字段表达式编译期校验 (fields 变更时)
  validateComputedExpressions(input.fields)

  // 若改动了 sql / datasourceId / cache 配置 / params / fields(含计算字段) -> 清理缓存
  const invalidating =
    input.sql !== undefined ||
    input.datasourceId !== undefined ||
    input.cacheEnabled !== undefined ||
    input.cacheTtl !== undefined ||
    input.params !== undefined ||
    input.fields !== undefined

  const updated = await prisma.dataset.update({
    where: { id },
    data: { ...input, updateBy: 'system' } as any,
  })

  if (invalidating) {
    const n = invalidateDatasetCache(tenantId, id)
    logger.debug({ datasetId: id, clearedEntries: n }, '数据集更新, 清理缓存')
  }

  logger.info({ id }, '更新数据集')
  return stripVO(updated)
}

export async function remove(id: number) {
  const tenantId = getTenantId()
  await prismaTransaction(async (tx) => {
    const ds = await tx.dataset.findUnique({
      where: { id },
      include: { _count: { select: { charts: true } } },
    })
    if (!ds) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
    ensureTenantScope(ds)
    await ensureDataScope(ds)
    if (ds._count.charts > 0) {
      throw new BizException(ErrorCode.DATASET_HAS_CHARTS)
    }
    await tx.dataset.update({ where: { id }, data: { deleted: true } })
  })

  const n = invalidateDatasetCache(tenantId, id)
  logger.debug({ datasetId: id, clearedEntries: n }, '数据集删除, 清理缓存')
  logger.info({ id }, '删除数据集')
}

// ============================================================================
// SQL 执行
// ============================================================================

export async function previewSql(input: PreviewDatasetInput, userId: number) {
  const cfg = await datasourceService.getDsConfigForQuery(input.datasourceId)

  // P2: 应用参数化查询 (使用 ? 占位符 + values 数组)
  const paramValues = input.params || {}
  const { sql: paramSql, values: paramVals } = applyParamsToSql(input.sql, paramValues)

  const safeLimit = sanitizeLimit(input.limit)
  const sqlBody = paramSql.trim().replace(/;$/, '')
  const { sql, values } =
    safeLimit !== null
      ? { sql: `${sqlBody} LIMIT ?`, values: [...paramVals, safeLimit] }
      : { sql: sqlBody, values: paramVals.length > 0 ? paramVals : undefined }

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
      const rawRows = (Array.isArray(extract.rows) ? (extract.rows as any[]) : []).slice()
      const fieldDefs = Array.isArray(ds.fields) ? (ds.fields as FieldDef[]) : undefined

      // 🔑 行级权限过滤 (在字段配置/计算字段之前, 规则引用原始列名)
      const scopedRows =
        rowRules.length > 0 ? filterRowsByRules(rawRows, rowRules, rowVars) : rawRows
      const transformed = applyFieldConfig(scopedRows, fieldDefs)

      const safeLimit = sanitizeLimit(limit)
      const finalRows = safeLimit !== null ? transformed.rows.slice(0, safeLimit) : transformed.rows
      const columns =
        transformed.columns.length > 0
          ? transformed.columns
          : Array.isArray(extract.columns)
            ? (extract.columns as string[])
            : []

      logger.debug({ datasetId: id, limit }, '数据集抽取快照命中')
      return filterResultColumns(
        { columns, rows: finalRows, rowCount: finalRows.length },
        deniedColumns,
      )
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
    const finalRows = safeLimit !== null ? transformed.rows.slice(0, safeLimit) : transformed.rows

    // 列名兜底: 空数据集时用上传时识别的列定义
    const storedCols = Array.isArray(data.columns)
      ? (data.columns as { name: string }[]).map((c) => c.name)
      : []
    const columns = transformed.columns.length > 0 ? transformed.columns : storedCols

    const result = filterResultColumns(
      { columns, rows: finalRows, rowCount: finalRows.length },
      deniedColumns,
    )

    if (ds.cacheEnabled) {
      const ttlMs = Math.max(0, ds.cacheTtl ?? 300) * 1000
      if (ttlMs > 0) {
        setDatasetCache(cacheKey, result, ttlMs)
        logger.debug({ datasetId: id, limit, ttlMs }, '文件数据集缓存回填')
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

  const { sql: finalSql, values } =
    safeLimit !== null
      ? { sql: `${scopedSql} LIMIT ?`, values: [...allValues, safeLimit] }
      : { sql: scopedSql, values: allValues.length > 0 ? allValues : undefined }

  try {
    const rawRows = await executeQuery(cfg, finalSql, values, true)

    // P2: 应用字段配置 (别名/类型转换/计算字段)
    const fieldDefs = Array.isArray(ds.fields) ? (ds.fields as FieldDef[]) : undefined
    const { rows, columns } = applyFieldConfig(rawRows, fieldDefs)

    const result = filterResultColumns({ columns, rows, rowCount: rows.length }, deniedColumns)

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

/** 🔑 fields 可能以 JSON 字符串或数组形式存储, 统一解析为字段定义数组 */
function normalizeFieldDefs(fields: unknown): FieldDef[] | undefined {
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
    limit,
    offset,
  })
  // ? 占位符顺序必须与 SQL 文本顺序一致: 数据集参数 → RLS → 筛选 → LIMIT/OFFSET
  const values = [
    ...paramVals,
    ...(rls?.values ?? []),
    ...(filterWhere?.values ?? []),
    limit,
    offset,
  ]

  try {
    const rows = await executeQuery(cfg, finalSql, values, true)
    const columns = [...groupBy.map((g) => g.output), ...metrics.map((m) => m.alias)]
    return { columns, rows, rowCount: rows.length }
  } catch (err: any) {
    logger.warn({ datasetId: id, datasourceId: ds.datasourceId, err }, '数据集聚合查询失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }
}

function sanitizeLimit(limit: unknown): number | null {
  if (limit === undefined || limit === null) return null
  const n = typeof limit === 'number' ? limit : parseInt(String(limit), 10)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n > 10000) return 10000
  return Math.floor(n)
}

function configErrorMsg(err: any): string | undefined {
  return process.env.NODE_ENV === 'development' ? err.message : undefined
}

// ============================================================================
// 🔑 文件数据集: 上传 / 替换数据 / 表达式校验
// ============================================================================

/** koa-multer 上传文件的最小结构 */
export interface UploadFile {
  originalname: string
  size: number
  buffer: Buffer
}

/**
 * 修复 busboy latin1 解码导致的中文文件名乱码:
 * UTF-8 字节被按 latin1 解码后会出现连续的 Â/Ã + 区间字符特征
 */
function decodeFilename(raw: string): string {
  if (/[\u00c2\u00c3][\u0080-\u00bf]/.test(raw)) {
    try {
      const fixed = Buffer.from(raw, 'latin1').toString('utf8')
      if (!fixed.includes('\uFFFD')) return fixed
    } catch {
      /* 保持原样 */
    }
  }
  return raw
}

/** 校验上传文件 (扩展名 / 大小) 并解析为结构化表格 */
async function parseUploadFile(file: UploadFile) {
  if (!file || !file.buffer) {
    throw new BizException(ErrorCode.PARAM_ERROR, '未上传文件')
  }
  const originalname = decodeFilename(file.originalname || '')
  const ext = path.extname(originalname).toLowerCase()
  if (!ALLOWED_FILE_EXTS.includes(ext)) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `不支持的文件格式 "${ext || '(无扩展名)'}", 仅支持 ${ALLOWED_FILE_EXTS.join(' / ')}${
        ext === '.xls' ? ' (旧版 .xls 请另存为 .xlsx)' : ''
      }`,
    )
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `文件大小 ${Math.ceil(file.size / 1024 / 1024)}MB 超过限制 (最大 ${MAX_UPLOAD_SIZE / 1024 / 1024}MB)`,
    )
  }

  let parsed
  try {
    parsed = await parseTabularFile(file.buffer, ext)
  } catch (err: any) {
    throw new BizException(ErrorCode.PARAM_ERROR, `文件解析失败: ${err?.message || '未知错误'}`)
  }

  if (parsed.columns.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '未识别到数据列, 请确认首行为表头')
  }
  if (parsed.columns.length > MAX_FILE_COLS) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `列数 ${parsed.columns.length} 超过限制 (最大 ${MAX_FILE_COLS} 列)`,
    )
  }
  if (parsed.rows.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '文件没有数据行')
  }
  if (parsed.rows.length > MAX_FILE_ROWS) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `数据行 ${parsed.rows.length} 超过限制 (最大 ${MAX_FILE_ROWS} 行), 请拆分文件`,
    )
  }
  return { parsed, originalname }
}

/** 上传 Excel/CSV 创建文件数据集 (type=file, 无数据源) */
export async function uploadFile(
  file: UploadFile,
  meta: { name?: string; description?: string },
  creatorId: number,
) {
  const { parsed, originalname } = await parseUploadFile(file)
  const tenantId = getTenantId()

  const name = (
    meta.name?.trim() ||
    path.basename(originalname, path.extname(originalname)) ||
    '文件数据集'
  ).slice(0, 100)

  const record = await prismaTransaction(async (tx) => {
    const ds = await (tx as any).dataset.create({
      data: {
        name,
        description: meta.description,
        type: 'file',
        datasourceId: null,
        sql: '',
        creatorId,
        createBy: 'system',
        tenantId,
      },
    })
    await (tx as any).datasetData.create({
      data: {
        datasetId: ds.id,
        columns: parsed.columns,
        rows: parsed.rows,
        rowCount: parsed.rows.length,
        fileName: originalname,
        fileSize: file.size,
      },
    })
    return ds
  })

  logger.info(
    {
      id: record.id,
      fileName: originalname,
      rows: parsed.rows.length,
      cols: parsed.columns.length,
    },
    '上传文件创建数据集',
  )
  return {
    ...record,
    rowCount: parsed.rows.length,
    fileName: originalname,
    columns: parsed.columns,
  }
}

/** 替换文件数据集的数据 (重新上传 Excel/CSV) */
export async function replaceFileData(id: number, file: UploadFile) {
  const ds = await getById(id)
  if (ds.type !== 'file') {
    throw new BizException(ErrorCode.PARAM_ERROR, '仅文件类型数据集支持替换数据文件')
  }
  const { parsed, originalname } = await parseUploadFile(file)
  const tenantId = getTenantId()

  await prisma.datasetData.upsert({
    where: { datasetId: id },
    create: {
      datasetId: id,
      columns: parsed.columns as any,
      rows: parsed.rows as any,
      rowCount: parsed.rows.length,
      fileName: originalname,
      fileSize: file.size,
    },
    update: {
      columns: parsed.columns as any,
      rows: parsed.rows as any,
      rowCount: parsed.rows.length,
      fileName: originalname,
      fileSize: file.size,
    },
  })

  const n = invalidateDatasetCache(tenantId, id)
  logger.debug({ datasetId: id, clearedEntries: n }, '文件数据替换, 清理缓存')
  logger.info({ id, fileName: originalname, rows: parsed.rows.length }, '替换文件数据集数据')
  return { rowCount: parsed.rows.length, columns: parsed.columns, fileName: originalname }
}

// ============================================================================
// 抽取模式 (P2-1): 将 SQL 数据集结果物化为本地快照, execute 优先读快照
// ============================================================================

/** 查询抽取状态 */
export async function getExtractInfo(id: number) {
  const ds = await prisma.dataset.findUnique({
    where: { id },
    select: { id: true, tenantId: true, creatorId: true, deleted: true },
  })
  if (!ds || ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)

  const extract = await prisma.datasetExtract.findUnique({
    where: { datasetId: id },
    select: { rowCount: true, lastExtractAt: true },
  })
  return {
    enabled: !!extract,
    rowCount: extract?.rowCount ?? 0,
    lastExtractAt: extract?.lastExtractAt ?? null,
  }
}

/** 立即抽取: 回源执行 SQL, 将原始行物化为快照 (不含 RLS/字段配置) */
export async function extractDataset(id: number) {
  const ds = await getById(id)
  if (ds.type === 'file') {
    throw new BizException(ErrorCode.PARAM_ERROR, '文件数据集已是本地快照, 无需抽取')
  }
  if (ds.datasourceId === null) {
    throw new BizException(
      ErrorCode.DATASET_QUERY_FAILED,
      'SQL 数据集未关联数据源, 请编辑数据集后重试',
    )
  }

  const cfg = await datasourceService.getDsConfigForQuery(ds.datasourceId)
  const paramDefs = Array.isArray(ds.params) ? (ds.params as ParamDef[]) : []
  const { sql: paramSql, values: paramVals } = applyParamsToSql(ds.sql, {}, paramDefs)
  const sqlBody = paramSql.trim().replace(/;$/, '')
  // 多取 1 行用于判断是否被截断
  const finalSql = `${sqlBody} LIMIT ?`
  const values = [...paramVals, MAX_EXTRACT_ROWS + 1]

  let rawRows: any[]
  try {
    rawRows = await executeQuery(cfg, finalSql, values, true)
  } catch (err: any) {
    logger.warn({ datasetId: id, datasourceId: ds.datasourceId, err }, '数据集抽取失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }

  const truncated = rawRows.length > MAX_EXTRACT_ROWS
  const rows = truncated ? rawRows.slice(0, MAX_EXTRACT_ROWS) : rawRows
  const columns = rows.length > 0 ? Object.keys(rows[0]) : []

  const record = await prisma.datasetExtract.upsert({
    where: { datasetId: id },
    create: {
      datasetId: id,
      columns: columns as any,
      rows: rows as any,
      rowCount: rows.length,
      lastExtractAt: new Date(),
    },
    update: {
      columns: columns as any,
      rows: rows as any,
      rowCount: rows.length,
      lastExtractAt: new Date(),
    },
  })

  const tenantId = getTenantId()
  invalidateDatasetCache(tenantId, id)
  logger.info({ datasetId: id, rows: rows.length, truncated }, '数据集抽取完成')

  return {
    enabled: true,
    rowCount: record.rowCount,
    lastExtractAt: record.lastExtractAt,
    truncated,
  }
}

/** 取消抽取: 删除快照, 恢复实时查询 */
export async function removeExtract(id: number) {
  await getById(id)
  await prisma.datasetExtract.deleteMany({ where: { datasetId: id } })
  invalidateDatasetCache(getTenantId(), id)
  logger.info({ datasetId: id }, '已取消数据抽取')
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

export const datasetService = {
  list,
  getById,
  create,
  update,
  remove,
  previewSql,
  execute,
  query,
  uploadFile,
  replaceFileData,
  getExtractInfo,
  extractDataset,
  removeExtract,
  validateCalcExpression,
}
