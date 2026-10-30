/**
 * ============================================================================
 * LRU + TTL 内存缓存工具
 * - 基于 Map 实现的简单 LRU: get 时 move-to-end, set 时超出 maxSize 删除 head
 * - 每条记录带 expiresAt, 读取时懒检查过期
 * - 用于数据集查询结果缓存
 * ============================================================================
 */

import { config } from '../config'
import logger from './logger'
import { getRedis } from './redis'

interface CacheEntry<V> {
  value: V
  expiresAt: number // timestamp ms
}

class LruTtlCache<K, V> {
  private map = new Map<K, CacheEntry<V>>()
  private readonly maxSize: number
  private readonly defaultTtlMs: number
  private readonly name: string

  constructor(options: { maxSize?: number; defaultTtlMs?: number; name?: string } = {}) {
    this.maxSize = options.maxSize ?? 500
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60 * 1000
    this.name = options.name ?? 'LruTtlCache'
  }

  set(key: K, value: V, ttlMs?: number): void {
    const ttl = ttlMs ?? this.defaultTtlMs
    const expiresAt = Date.now() + ttl

    if (this.map.has(key)) {
      this.map.delete(key)
    }

    this.map.set(key, { value, expiresAt })

    if (this.map.size > this.maxSize) {
      const headKey = this.map.keys().next().value
      if (headKey !== undefined) {
        this.map.delete(headKey)
      }
    }
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined

    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key)
      return undefined
    }

    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  deleteByPrefix(prefix: string): number {
    let count = 0
    for (const k of this.map.keys()) {
      if (typeof k === 'string' && k.startsWith(prefix)) {
        this.map.delete(k)
        count++
      }
    }
    if (count > 0) {
      logger.debug({ cache: this.name, prefix, count }, '缓存按前缀清理')
    }
    return count
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }

  purgeExpired(): number {
    const now = Date.now()
    let count = 0
    for (const [k, v] of this.map.entries()) {
      if (v.expiresAt <= now) {
        this.map.delete(k)
        count++
      }
    }
    if (count > 0) {
      logger.debug({ cache: this.name, count }, '过期缓存已清理')
    }
    return count
  }
}

/** 数据集查询结果缓存结构 */
export type DatasetQueryResult = { columns: string[]; rows: any[]; rowCount: number }

export const datasetQueryCache = new LruTtlCache<string, DatasetQueryResult>({
  maxSize: 300,
  defaultTtlMs: 5 * 60 * 1000,
  name: 'DatasetQueryCache',
})

export function buildDatasetCacheKey(tenantId: number, datasetId: number, limit?: number): string {
  return `ds:${tenantId}:${datasetId}:${limit ?? 'nolimit'}`
}

/** Redis 全局缓存 key (与内存 key 隔离前缀) */
function redisCacheKey(cacheKey: string): string {
  return `${config.redisKeyPrefix}cache:${cacheKey}`
}

/**
 * 读取数据集缓存: 先 L1 本地, 未命中时查 L2 Redis 并回填 L1
 * Redis 不可用或异常时等价于纯本地缓存
 */
export async function getDatasetCache(cacheKey: string): Promise<DatasetQueryResult | undefined> {
  const local = datasetQueryCache.get(cacheKey)
  if (local) return local

  const redis = getRedis()
  if (!redis) return undefined

  try {
    const raw = await redis.get(redisCacheKey(cacheKey))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as DatasetQueryResult
    // 回填 L1, TTL 使用默认值; L2 自身 TTL 由写入时控制
    datasetQueryCache.set(cacheKey, parsed)
    logger.debug({ cacheKey }, '数据集缓存 L2 命中并回填 L1')
    return parsed
  } catch (err) {
    logger.warn({ err, cacheKey }, 'Redis 缓存读取失败, 仅使用 L1')
    return undefined
  }
}

/**
 * 写入数据集缓存: L1 同步写入, L2 异步写入 (失败不影响主流程)
 */
export function setDatasetCache(cacheKey: string, value: DatasetQueryResult, ttlMs: number): void {
  datasetQueryCache.set(cacheKey, value, ttlMs)

  const redis = getRedis()
  if (!redis) return
  redis.set(redisCacheKey(cacheKey), JSON.stringify(value), 'PX', ttlMs).catch((err) => {
    logger.warn({ err, cacheKey }, 'Redis 缓存写入失败, 仅保留 L1')
  })
}

/**
 * 失效数据集缓存: 同步清 L1, 异步清理 L2 (不阻塞调用方)
 */
export function invalidateDatasetCache(tenantId: number, datasetId: number): number {
  const prefix = `ds:${tenantId}:${datasetId}:`
  const count = datasetQueryCache.deleteByPrefix(prefix)

  const redis = getRedis()
  if (redis) {
    void clearRedisByPrefix(`${config.redisKeyPrefix}cache:${prefix}`).catch(() => {
      // clearRedisByPrefix 内部已记录日志
    })
  }
  return count
}

/** 按前缀扫描删除 Redis 缓存 (SCAN 避免阻塞) */
async function clearRedisByPrefix(matchPattern: string): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  try {
    let cursor = '0'
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${matchPattern}*`, 'COUNT', 200)
      cursor = next
      if (keys.length > 0) await redis.del(...keys)
    } while (cursor !== '0')
    logger.debug({ matchPattern }, 'Redis 缓存前缀清理完成')
  } catch (err) {
    logger.warn({ err, matchPattern }, 'Redis 缓存前缀清理失败')
  }
}

if (typeof setInterval !== 'undefined') {
  const timer = setInterval(() => {
    datasetQueryCache.purgeExpired()
  }, 60 * 1000)
  if (typeof timer.unref === 'function') timer.unref()
}
