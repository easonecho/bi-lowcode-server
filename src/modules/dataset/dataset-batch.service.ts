/**
 * ============================================================================
 * 数据集批量取数 Service
 * ============================================================================
 * 设计:
 *   - 单次最多 20 项, 并发上限 4: 避免 20 个图表同时打满外部数据源连接池
 *   - 逐项 try/catch: 单个数据集失败不阻塞其它数据集返回
 *   - 每项仍完整走 execute/query/fetchPage, 租户/数据范围/RLS/列级权限语义不变
 *   - 结果保持请求顺序, 前端可按 key 或下标对应
 * ============================================================================
 */

import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import logger from '../../utils/logger'
import { DEFAULT_QUERY_LIMIT } from './dataset-helpers'
import { execute, query } from './dataset-query.service'
import { fetchPage } from './dataset-page.service'
import type { BatchDatasetItem } from './dataset.dto'

/** 单次批量请求最多取数的数据集数量 (与 DTO 上限保持一致) */
export const BATCH_MAX_ITEMS = 20
/** 单项并发上限: 外部数据源连接池较小, 并发过高会互相等待甚至超时 */
export const BATCH_CONCURRENCY = 4

export interface DatasetBatchItemResult {
  /** 客户端传入的标识 (未传时为 undefined) */
  key?: string
  datasetId: number
  kind: BatchDatasetItem['kind']
  ok: boolean
  data?: unknown
  error?: { code: number; message: string }
}

/** 按 kind 分发到既有查询入口, 保证批量与单请求行为一致 */
async function runItem(item: BatchDatasetItem): Promise<unknown> {
  switch (item.kind) {
    case 'execute':
      return execute(item.datasetId, item.limit ?? DEFAULT_QUERY_LIMIT, item.params)
    case 'query':
      return query(item.datasetId, item.query, item.query.params)
    case 'page':
      return fetchPage(item.datasetId, item.page ?? {})
  }
}

/**
 * 错误收敛: 业务异常保留原始错误码/中文提示, 其余错误只回传统一文案,
 * 避免把 SQL、连接串等内部信息透出到批量响应中。
 */
function toItemError(err: unknown): { code: number; message: string } {
  if (err instanceof BizException) {
    return { code: err.code, message: err.message }
  }
  logger.warn({ err }, '批量取数单项失败')
  return { code: ErrorCode.DATASET_QUERY_FAILED, message: '数据集查询失败' }
}

/**
 * 批量取数。
 * @param items 已通过 Zod 校验的取数项 (最多 BATCH_MAX_ITEMS 项)
 */
export async function batchQuery(items: BatchDatasetItem[]): Promise<DatasetBatchItemResult[]> {
  if (items.length === 0) return []
  if (items.length > BATCH_MAX_ITEMS) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `单次最多 ${BATCH_MAX_ITEMS} 个取数项, 收到 ${items.length} 个`,
    )
  }

  const results: DatasetBatchItemResult[] = new Array(items.length)
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++
      const item = items[index]
      try {
        results[index] = {
          key: item.key,
          datasetId: item.datasetId,
          kind: item.kind,
          ok: true,
          data: await runItem(item),
        }
      } catch (err) {
        results[index] = {
          key: item.key,
          datasetId: item.datasetId,
          kind: item.kind,
          ok: false,
          error: toItemError(err),
        }
      }
    }
  }

  const workerCount = Math.min(BATCH_CONCURRENCY, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

export const datasetBatchService = { batchQuery }
