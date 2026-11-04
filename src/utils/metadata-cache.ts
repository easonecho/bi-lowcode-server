/**
 * ============================================================================
 * 元数据缓存 (数据集 / 数据源结构 / 行级与列级权限规则)
 * ============================================================================
 * 背景:
 *   一次看板首屏取数中，每个图表都会重复查询数据集、数据源、抽取快照、行权限规则、
 *   列权限规则等元数据。20 个图表 ≈ 60~200 次 Prisma 往返，而元数据本身变化缓慢。
 *
 * 设计:
 *   - 仅进程内 L1 缓存, 默认 60s; 元数据变更时由各 Service 主动失效
 *   - 只缓存「查询结果」, 不缓存权限判定: 调用方每次仍需执行租户/数据范围校验,
 *     避免缓存绕过权限
 *   - 统一前缀便于按数据集/数据源整组失效
 * ============================================================================
 */

import { config } from '../config'
import { LruTtlCache } from './cache'
import logger from './logger'

/** 默认 TTL (可通过 METADATA_CACHE_TTL_MS 调整) */
export const DEFAULT_METADATA_TTL_MS = config.metadataCacheTtlMs

/** 元数据条目很小 (字段定义/规则数组), 用条数上限即可约束内存 */
const metadataCache = new LruTtlCache<string, unknown>({
  maxSize: 2000,
  defaultTtlMs: DEFAULT_METADATA_TTL_MS,
  name: 'MetadataCache',
})

/** 构造元数据 key (各段用 : 连接, 便于按前缀清理) */
export function buildMetaKey(...parts: Array<string | number>): string {
  return `meta:${parts.join(':')}`
}

/** 数据集元数据前缀: meta:ds:<tenantId>:<datasetId>: */
export function datasetMetaPrefix(tenantId: number, datasetId: number): string {
  return `meta:ds:${tenantId}:${datasetId}:`
}

/** 数据源元数据前缀: meta:dsrc:<tenantId>:<datasourceId>: */
export function datasourceMetaPrefix(tenantId: number, datasourceId: number): string {
  return `meta:dsrc:${tenantId}:${datasourceId}:`
}

/**
 * 读取缓存, 未命中时执行 loader 并回填。
 * loader 返回 undefined 时不写入缓存 (避免把失败/空实现缓存成命中)。
 */
export async function cachedMetadata<T>(
  key: string,
  loader: () => Promise<T>,
  ttlMs: number = DEFAULT_METADATA_TTL_MS,
): Promise<T> {
  const hit = metadataCache.get(key)
  if (hit !== undefined) return hit as T

  const value = await loader()
  if (value !== undefined) {
    metadataCache.set(key, value, ttlMs)
  }
  return value
}

/** 按前缀清理 (返回清理条数) */
export function invalidateMetadataByPrefix(prefix: string): number {
  return metadataCache.deleteByPrefix(prefix)
}

/** 数据集变更/权限规则变更后调用 */
export function invalidateDatasetMetadata(tenantId: number, datasetId: number): number {
  const count = invalidateMetadataByPrefix(datasetMetaPrefix(tenantId, datasetId))
  if (count > 0) logger.debug({ tenantId, datasetId, count }, '数据集元数据缓存已清理')
  return count
}

/** 数据源变更后调用 */
export function invalidateDatasourceMetadata(tenantId: number, datasourceId: number): number {
  const count = invalidateMetadataByPrefix(datasourceMetaPrefix(tenantId, datasourceId))
  if (count > 0) logger.debug({ tenantId, datasourceId, count }, '数据源元数据缓存已清理')
  return count
}

/**
 * 用户角色/权限变更后调用: 清理该用户的行级/列级/distinct 权限元数据缓存。
 * 元数据 key 形如 meta:ds:<tenant>:<dataset>:rls:<userId>:<roleIds>
 */
export function invalidateUserMetadata(tenantId: number, userId: number): number {
  const prefix = `meta:ds:${tenantId}:`
  const markers = [`:rls:${userId}:`, `:cols:${userId}:`, `:distinct:${userId}:`]
  const count = metadataCache.deleteByPredicate(
    (key) => key.startsWith(prefix) && markers.some((marker) => key.includes(marker)),
  )
  if (count > 0) logger.debug({ tenantId, userId, count }, '用户权限元数据缓存已清理')
  return count
}

/** 仅用于测试 */
export function resetMetadataCacheForTest(): void {
  metadataCache.clear()
}

/** 当前缓存条数 (监控/测试) */
export function metadataCacheSize(): number {
  return metadataCache.size
}
