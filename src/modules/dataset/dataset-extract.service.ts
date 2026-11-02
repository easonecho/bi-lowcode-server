/**
 * ============================================================================
 * 数据集抽取模式 Service (P2-1)
 * - 将 SQL 数据集结果物化为本地快照, execute 优先读快照
 * - 快照仅存原始行 (不含 RLS/字段配置), 每次执行动态应用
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
import { getById } from './dataset-crud.service'
import { applyParamsToSql, configErrorMsg } from './dataset-helpers'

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
