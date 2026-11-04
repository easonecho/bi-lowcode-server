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
  bytes: number
}

export class LruTtlCache<K, V> {
  private map = new Map<K, CacheEntry<V>>()
  private totalBytes = 0
  private readonly maxSize: number
  private readonly maxBytes: number
  private readonly defaultTtlMs: number
  private readonly name: string

  constructor(
    options: { maxSize?: number; maxBytes?: number; defaultTtlMs?: number; name?: string } = {},
  ) {
    this.maxSize = options.maxSize ?? 500
    // 🔑 条数上限无法约束内存：单条数据集结果可能是几十 MB。
    //   maxBytes 为 0 / 未设置时退化为仅按条数淘汰。
    this.maxBytes = options.maxBytes ?? 0
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60 * 1000
    this.name = options.name ?? 'LruTtlCache'
  }

  /**
   * @param bytes 该条目的近似字节数。未提供时按 1 计（等价于仅按条数限制）
   */
  set(key: K, value: V, ttlMs?: number, bytes = 1): void {
    const ttl = ttlMs ?? this.defaultTtlMs
    const expiresAt = Date.now() + ttl

    const existing = this.map.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.map.delete(key)
    }

    this.map.set(key, { value, expiresAt, bytes })
    this.totalBytes += bytes

    // 先按条数淘汰，再按字节上限淘汰（均从最久未使用的一端开始）
    while (this.map.size > this.maxSize) {
      this.evictOldest()
    }
    while (this.maxBytes > 0 && this.totalBytes > this.maxBytes && this.map.size > 0) {
      this.evictOldest()
    }
  }

  private evictOldest(): void {
    const headKey = this.map.keys().next().value
    if (headKey === undefined) return
    const entry = this.map.get(headKey)
    if (entry) this.totalBytes -= entry.bytes
    this.map.delete(headKey)
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined

    if (entry.expiresAt <= Date.now()) {
      this.totalBytes -= entry.bytes
      this.map.delete(key)
      return undefined
    }

    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  delete(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    this.totalBytes -= entry.bytes
    return this.map.delete(key)
  }

  /**
   * 按 key 谓词删除 (用于按用户/权限维度清理, 不局限于前缀)
   */
  deleteByPredicate(predicate: (key: K) => boolean): number {
    let count = 0
    for (const [k, entry] of this.map.entries()) {
      if (predicate(k)) {
        this.totalBytes -= entry.bytes
        this.map.delete(k)
        count++
      }
    }
    return count
  }

  deleteByPrefix(prefix: string): number {
    const count = this.deleteByPredicate((k) => typeof k === 'string' && k.startsWith(prefix))
    if (count > 0) {
      logger.debug({ cache: this.name, prefix, count }, '缓存按前缀清理')
    }
    return count
  }

  clear(): void {
    this.map.clear()
    this.totalBytes = 0
  }

  get size(): number {
    return this.map.size
  }

  /** 当前缓存占用的近似字节数 */
  get bytes(): number {
    return this.totalBytes
  }

  purgeExpired(): number {
    const now = Date.now()
    let count = 0
    for (const [k, v] of this.map.entries()) {
      if (v.expiresAt <= now) {
        this.totalBytes -= v.bytes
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
  // 结果集单条可达数十 MB，必须同时限制总字节数，避免 300 条撑爆进程内存
  maxBytes: 128 * 1024 * 1024,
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
    datasetQueryCache.set(cacheKey, parsed, undefined, Buffer.byteLength(raw))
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
export function setDatasetCache(
  cacheKey: string,
  value: DatasetQueryResult,
  ttlMs: number,
  opts: { localOnly?: boolean } = {},
): void {
  // 序列化一次，既用于 Redis 写入，也用于 L1 字节计量
  const serialized = JSON.stringify(value)
  datasetQueryCache.set(cacheKey, value, ttlMs, Buffer.byteLength(serialized))

  // 服务端分页的基表可能非常大，默认只留在本机 L1，避免占用 Redis 带宽与内存
  if (opts.localOnly) return

  const redis = getRedis()
  if (!redis) return
  redis.set(redisCacheKey(cacheKey), serialized, 'PX', ttlMs).catch((err) => {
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

/**
 * 失效指定用户的数据集结果缓存 (用户换角色/权限变更后调用)
 * - 结果缓存 key 形如 ds:<tenant>:<dataset>:<limit>:u<userId>[:r<roleIds>][:...]
 * - L1 同步清理; L2 Redis 按租户前缀 SCAN 后按用户段过滤, 不阻塞调用方
 */
export function invalidateUserDatasetCache(tenantId: number, userId: number): number {
  const tenantPrefix = `ds:${tenantId}:`
  const matchesUser = (key: string) =>
    key.startsWith(tenantPrefix) && (key.includes(`:u${userId}:`) || key.endsWith(`:u${userId}`))

  const count = datasetQueryCache.deleteByPredicate(matchesUser)

  const redis = getRedis()
  if (redis) {
    const redisCachePrefix = `${config.redisKeyPrefix}cache:`
    void clearRedisByPrefix(`${redisCachePrefix}${tenantPrefix}`, (key) =>
      matchesUser(key.startsWith(redisCachePrefix) ? key.slice(redisCachePrefix.length) : key),
    ).catch(() => {
      // clearRedisByPrefix 内部已记录日志
    })
  }
  if (count > 0) {
    logger.debug({ tenantId, userId, count }, '用户数据集结果缓存已清理')
  }
  return count
}

/** 按前缀扫描删除 Redis 缓存 (SCAN 避免阻塞), 可传入 keyFilter 做二次过滤 */
async function clearRedisByPrefix(
  matchPattern: string,
  keyFilter?: (key: string) => boolean,
): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  let deleted = 0
  try {
    let cursor = '0'
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${matchPattern}*`, 'COUNT', 200)
      cursor = next
      const targets = keyFilter ? keys.filter(keyFilter) : keys
      if (targets.length > 0) {
        await redis.del(...targets)
        deleted += targets.length
      }
    } while (cursor !== '0')
    logger.debug({ matchPattern, deleted }, 'Redis 缓存前缀清理完成')
  } catch (err) {
    logger.warn({ err, matchPattern }, 'Redis 缓存前缀清理失败')
  }
  return deleted
}

if (typeof setInterval !== 'undefined') {
  const timer = setInterval(() => {
    datasetQueryCache.purgeExpired()
  }, 60 * 1000)
  if (typeof timer.unref === 'function') timer.unref()
}
