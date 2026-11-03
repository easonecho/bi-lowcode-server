/**
 * ============================================================================
 * 数据集抽取模式 Service (P2-1)
 * - 将 SQL 数据集结果物化为本地快照, execute 优先读快照
 * - 快照仅存原始行 (不含 RLS/字段配置), 每次执行动态应用
 * - 支持按 cron 定时刷新快照 (调度器调用 runDueExtracts)
 * ============================================================================
 */

import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { executeQuery } from '../../utils/db-pool'
import { datasourceService } from '../datasource/datasource.service'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'
import type { ParamDef } from './dataset.dto'
import { getTenantId, ensureTenantScope } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { invalidateDatasetCache } from '../../utils/cache'
import { invalidateDatasetMetadata } from '../../utils/metadata-cache'
import { getById } from './dataset-crud.service'
import { applyLimitToSql, applyParamsToSql, configErrorMsg } from './dataset-helpers'
import { isValidCron } from '../../utils/cron'
import { shouldRunExtract } from '../../utils/extract-refresh'

/** 抽取模式单次最大行数 (防止快照过大) */
const MAX_EXTRACT_ROWS = 100000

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
    select: {
      rowCount: true,
      lastExtractAt: true,
      refreshEnabled: true,
      refreshCron: true,
      lastAutoRunAt: true,
    },
  })
  return {
    enabled: !!extract,
    rowCount: extract?.rowCount ?? 0,
    lastExtractAt: extract?.lastExtractAt ?? null,
    refreshEnabled: extract?.refreshEnabled ?? false,
    refreshCron: extract?.refreshCron ?? null,
    lastAutoRunAt: extract?.lastAutoRunAt ?? null,
  }
}

interface SnapshotSource {
  id: number
  sql: string
  params: unknown
  datasourceId: number
}

/** 回源执行 SQL 并物化快照 (供手动抽取与定时刷新复用) */
async function materializeSnapshot(ds: SnapshotSource) {
  const cfg = await datasourceService.getDsConfigForQuery(ds.datasourceId)
  const paramDefs = Array.isArray(ds.params) ? (ds.params as ParamDef[]) : []
  // 🔑 抽取/定时刷新没有请求参数上下文，只能依赖参数默认值。
  //   必填参数缺默认值时直接给出可操作的错误，避免绑定 NULL 后产出失真快照。
  for (const def of paramDefs) {
    if (def.required && def.defaultValue === undefined) {
      throw new BizException(
        ErrorCode.PARAM_ERROR,
        `抽取模式要求必填参数 "${def.name}" 设置默认值，否则无法在定时任务中执行`,
      )
    }
  }
  const { sql: paramSql, values: paramVals } = applyParamsToSql(ds.sql, {}, paramDefs)
  const sqlBody = paramSql.trim().replace(/;$/, '')
  // 多取 1 行用于判断是否被截断；原 SQL 自带 LIMIT 时由 helper 包一层子查询
  const finalSql = applyLimitToSql(sqlBody, MAX_EXTRACT_ROWS + 1)
  const values = paramVals.length > 0 ? paramVals : undefined

  let rawRows: any[]
  try {
    rawRows = await executeQuery(cfg, finalSql, values, true)
  } catch (err: any) {
    logger.warn({ datasetId: ds.id, datasourceId: ds.datasourceId, err }, '数据集抽取失败')
    throw new BizException(ErrorCode.DATASET_QUERY_FAILED, configErrorMsg(err))
  }

  const truncated = rawRows.length > MAX_EXTRACT_ROWS
  const rows = truncated ? rawRows.slice(0, MAX_EXTRACT_ROWS) : rawRows
  const columns = rows.length > 0 ? Object.keys(rows[0]) : []

  const record = await prisma.datasetExtract.upsert({
    where: { datasetId: ds.id },
    create: {
      datasetId: ds.id,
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

  return { rowCount: record.rowCount, lastExtractAt: record.lastExtractAt, truncated }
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

  const result = await materializeSnapshot({
    id,
    sql: ds.sql,
    params: ds.params,
    datasourceId: ds.datasourceId,
  })

  const tenantId = getTenantId()
  invalidateDatasetCache(tenantId, id)
  invalidateDatasetMetadata(tenantId, id)
  logger.info(
    { datasetId: id, rows: result.rowCount, truncated: result.truncated },
    '数据集抽取完成',
  )

  return {
    enabled: true,
    rowCount: result.rowCount,
    lastExtractAt: result.lastExtractAt,
    truncated: result.truncated,
  }
}

/** 取消抽取: 删除快照, 恢复实时查询 */
export async function removeExtract(id: number) {
  await getById(id)
  await prisma.datasetExtract.deleteMany({ where: { datasetId: id } })
  const tenantId = getTenantId()
  invalidateDatasetCache(tenantId, id)
  invalidateDatasetMetadata(tenantId, id)
  logger.info({ datasetId: id }, '已取消数据抽取')
}

/** 更新定时刷新配置 (未生成快照时不允许启用) */
export async function updateExtractRefresh(id: number, input: { enabled: boolean; cron?: string }) {
  const ds = await getById(id)
  if (ds.type === 'file') {
    throw new BizException(ErrorCode.PARAM_ERROR, '文件数据集无需定时刷新')
  }

  const extract = await prisma.datasetExtract.findUnique({
    where: { datasetId: id },
    select: { datasetId: true },
  })
  if (!extract) {
    throw new BizException(ErrorCode.PARAM_ERROR, '请先执行「立即抽取」生成快照后再配置定时刷新')
  }

  const cron = input.cron?.trim() || null
  if (cron && !isValidCron(cron)) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      'cron 表达式无效, 需为标准 5 段格式 (分 时 日 月 周)',
    )
  }
  if (input.enabled && !cron) {
    throw new BizException(ErrorCode.PARAM_ERROR, '启用定时刷新时必须提供 cron 表达式')
  }

  const record = await prisma.datasetExtract.update({
    where: { datasetId: id },
    data: {
      refreshEnabled: input.enabled,
      refreshCron: cron,
    },
    select: { refreshEnabled: true, refreshCron: true },
  })

  logger.info({ datasetId: id, ...record }, '数据集定时刷新配置已更新')
  return record
}

/** 定时刷新所有到期的抽取快照 (scheduler 调用, 无 HTTP 上下文) */
export async function runDueExtracts(now = new Date()) {
  const records = await prisma.datasetExtract.findMany({
    where: { refreshEnabled: true, refreshCron: { not: null } },
    select: {
      datasetId: true,
      refreshEnabled: true,
      refreshCron: true,
      lastAutoRunAt: true,
      dataset: {
        select: {
          id: true,
          tenantId: true,
          type: true,
          datasourceId: true,
          sql: true,
          params: true,
          deleted: true,
        },
      },
    },
  })

  let succeeded = 0
  let failed = 0
  let skipped = 0

  for (const record of records) {
    const ds = record.dataset
    if (!ds || ds.deleted || ds.type === 'file' || ds.datasourceId === null) {
      skipped++
      continue
    }
    if (!shouldRunExtract(record, now)) {
      skipped++
      continue
    }

    try {
      const result = await materializeSnapshot({
        id: ds.id,
        sql: ds.sql,
        params: ds.params,
        datasourceId: ds.datasourceId,
      })
      await prisma.datasetExtract.update({
        where: { datasetId: ds.id },
        data: { lastAutoRunAt: now },
      })
      invalidateDatasetCache(ds.tenantId, ds.id)
      invalidateDatasetMetadata(ds.tenantId, ds.id)
      succeeded++
      logger.info(
        { datasetId: ds.id, rows: result.rowCount, truncated: result.truncated },
        '数据集定时抽取完成',
      )
    } catch (err) {
      failed++
      logger.warn({ datasetId: ds.id, err }, '数据集定时抽取失败')
    }
  }

  return { total: records.length, succeeded, failed, skipped }
}
