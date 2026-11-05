/**
 * ============================================================================
 * 数据集 CRUD Service
 * - 租户隔离 / 数据范围 / 逻辑删除
 * - 计算字段表达式编译期校验
 * - 更新与删除后清理查询缓存
 * ============================================================================
 */

import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { prismaTransaction } from '../../utils/base-service'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'
import { CreateDatasetInput, UpdateDatasetInput } from './dataset.dto'
import { getTenantId, ensureTenantScope, getAuditUsername } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { invalidateDatasetCache } from '../../utils/cache'
import { buildMetaKey, cachedMetadata, invalidateDatasetMetadata } from '../../utils/metadata-cache'
import { validateComputedExpressions } from './dataset-helpers'

function stripVO(ds: any) {
  return ds
}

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
  const tenantId = getTenantId()
  // 详情含 _count/extract 摘要, 60s 缓存; 权限判定仍每次执行
  const ds = await cachedMetadata(buildMetaKey('ds', tenantId, id, 'detail'), () =>
    prisma.dataset.findUnique({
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
    }),
  )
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
      createBy: getAuditUsername(),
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
    data: { ...input, updateBy: getAuditUsername() } as any,
  })

  if (invalidating) {
    const n = invalidateDatasetCache(tenantId, id)
    logger.debug({ datasetId: id, clearedEntries: n }, '数据集更新, 清理缓存')
  }
  // 详情/执行元数据一并失效 (name/description/fields 等任意字段都可能变化)
  invalidateDatasetMetadata(tenantId, id)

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
  invalidateDatasetMetadata(tenantId, id)
  logger.debug({ datasetId: id, clearedEntries: n }, '数据集删除, 清理缓存')
  logger.info({ id }, '删除数据集')
}
