/**
 * ============================================================================
 * 分布式锁 (基于 Redis SET NX PX + Lua 安全释放)
 * ============================================================================
 * 设计:
 *   - 获取: SET key token PX ttlMs NX, 返回 OK 表示拿到锁
 *   - 释放: Lua 脚本 compare-and-del, 只删除自己持有的锁, 避免误释放他人锁
 *   - Redis 不可用: 回退进程内互斥 Set, 同 key 并发时只有一方获得, 保证单实例语义不变
 *   - withLock 返回 { acquired, result }, 未拿到锁则由调用方决定跳过逻辑
 * ============================================================================
 */

import { config } from '../config'
import logger from './logger'
import { getRedis } from './redis'

/** 只依赖用到的方法, 便于单测注入假实现 */
export interface LockRedis {
  set(...args: any[]): Promise<unknown>
  eval(...args: any[]): Promise<unknown>
}

export interface LockResult<T> {
  /** 是否成功获得锁 */
  acquired: boolean
  /** fn 的返回值 (未获得锁时为 undefined) */
  result?: T
}

/** 释放锁: 只有 token 匹配才删除 */
const RELEASE_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`

/** 进程内互斥 (Redis 不可用时回退) */
const localHeld = new Set<string>()

function acquireLocal(key: string): boolean {
  if (localHeld.has(key)) return false
  localHeld.add(key)
  return true
}

function releaseLocal(key: string): void {
  localHeld.delete(key)
}

/**
 * 尝试获取锁并执行 fn
 * @param key 锁标识 (不含前缀)
 * @param ttlMs 锁自动过期时间, 防止持有者崩溃后死锁
 * @param fn 拿到锁后执行的逻辑
 * @param redis 可注入的 Redis 实现 (默认取全局单例)
 */
export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  redis: LockRedis | null = getRedis(),
): Promise<LockResult<T>> {
  if (redis) {
    const fullKey = `${config.redisKeyPrefix}lock:${key}`
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`

    let redisFailed = false
    let acquired = false
    try {
      acquired = (await redis.set(fullKey, token, 'PX', ttlMs, 'NX')) === 'OK'
    } catch (err) {
      // Redis 异常 -> 回退进程内互斥, 保证调度不会被中断
      redisFailed = true
      logger.warn({ err, key }, 'Redis 分布式锁不可用, 回退进程内互斥')
    }

    if (!redisFailed) {
      // Redis 可用: 锁被其他实例持有时直接跳过, 不能再用进程内锁重复执行
      if (!acquired) return { acquired: false }
      try {
        return { acquired: true, result: await fn() }
      } finally {
        redis.eval(RELEASE_SCRIPT, 1, fullKey, token).catch((err) => {
          // 释放失败时依赖 TTL 自动过期
          logger.warn({ err, key }, 'Redis 锁释放失败, 等待 TTL 自动过期')
        })
      }
    }
  }

  if (!acquireLocal(key)) return { acquired: false }
  try {
    return { acquired: true, result: await fn() }
  } finally {
    releaseLocal(key)
  }
}
