/**
 * ============================================================================
 * 数据集查询元数据加载
 * ============================================================================
 * execute / query / fetchPage 每次都会读取数据集定义 (SQL、字段配置、参数、缓存配置)
 * 及关联数据源。同一看板多个图表绑定不同数据集时, 这些查询会重复几十次。
 *
 * 这里加 60s 进程内缓存, 但**权限校验仍在每次请求执行**:
 *   - 缓存只省数据库往返, 不缓存 tenant/dataScope 判定结果
 *   - 数据集定义变更后由 dataset-crud / 文件替换 / 抽取刷新主动失效
 * ============================================================================
 */

import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { ensureTenantScope, getTenantId } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { buildMetaKey, cachedMetadata } from '../../utils/metadata-cache'

/** 数据集 + 关联数据源的查询结果类型 */
export type DatasetWithDatasource = Prisma.DatasetGetPayload<{
  include: { datasource: true }
}>

/**
 * 读取数据集执行元数据 (含数据源)。
 * 缓存命中后仍执行租户隔离与数据范围校验, 确保撤权后不会因缓存继续访问。
 */
export async function loadDatasetMeta(id: number): Promise<DatasetWithDatasource> {
  const tenantId = getTenantId()
  const ds = await cachedMetadata<DatasetWithDatasource | null>(
    buildMetaKey('ds', tenantId, id, 'row'),
    () => prisma.dataset.findUnique({ where: { id }, include: { datasource: true } }),
  )
  if (!ds || ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)

  // 每次请求都重新判断, 不信任缓存中的权限结论
  ensureTenantScope(ds)
  await ensureDataScope(ds)
  return ds
}
