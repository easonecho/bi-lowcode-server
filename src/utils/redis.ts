/**
 * ============================================================================
 * Redis 客户端 (可选组件)
 * ============================================================================
 * 设计目标:
 *   - 未配置 REDIS_URL 时不创建连接, 限流/缓存/调度锁自动回退进程内实现
 *   - 懒连接 + 短重试: Redis 不可用时快速失败, 不阻塞请求与启动
 *   - 全局单例, 启动时 initRedis(), 关闭时 closeRedis()
 *   - 失败只告警一次, 避免日志刷屏
 * ============================================================================
 */

import Redis from 'ioredis'

import { config } from '../config'
import logger from './logger'

let client: Redis | null = null
let initialized = false
let warned = false

/** 是否配置了 Redis (不代表连接可用) */
export function isRedisEnabled(): boolean {
  return Boolean(config.redisUrl)
}

/** Redis 连接是否已就绪 */
export function isRedisReady(): boolean {
  return client !== null && client.status === 'ready'
}

/**
 * 获取 Redis 客户端: 仅就绪时返回, 否则返回 null (调用方回退进程内实现)
 */
export function getRedis(): Redis | null {
  return isRedisReady() ? client : null
}

function warnOnce(message: string, detail?: unknown): void {
  if (warned) return
  warned = true
  logger.warn({ err: detail }, message)
}

/**
 * 初始化 Redis 连接 (幂等)
 * @returns 是否可用; 未配置或连接失败均返回 false, 不抛异常
 */
export async function initRedis(): Promise<boolean> {
  if (initialized) return isRedisReady()
  initialized = true

  if (!isRedisEnabled()) {
    logger.info('未配置 REDIS_URL, 限流/缓存/调度锁使用进程内实现')
    return false
  }

  const conn = new Redis(config.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false, // Redis 不可用时立即失败, 不排队
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 1000)),
  })

  conn.on('error', (err) => warnOnce('Redis 连接异常, 相关能力回退进程内实现', err))
  conn.on('ready', () => {
    warned = false
    logger.info('Redis 连接成功 (限流/缓存/调度锁支持多实例)')
  })

  try {
    await conn.connect()
    client = conn
    return true
  } catch (err) {
    warnOnce('Redis 连接失败, 相关能力回退进程内实现', err)
    conn.disconnect()
    client = null
    return false
  }
}

/** 关闭 Redis 连接 (优雅退出) */
export async function closeRedis(): Promise<void> {
  const conn = client
  client = null
  if (!conn) return
  try {
    await conn.quit()
  } catch {
    conn.disconnect()
  }
}
