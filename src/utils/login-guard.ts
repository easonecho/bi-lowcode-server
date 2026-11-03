/**
 * ============================================================================
 * BI 低代码平台 - 登录失败锁定
 * ============================================================================
 * 目标:
 *   - 同一 (用户名 + 客户端 IP) 连续失败 N 次后锁定一段时间
 *   - 避免仅按用户名锁定导致攻击者可恶意锁死他人账号
 *
 * 实现:
 *   - Redis 可用时使用 INCR + PEXPIRE, 多实例共享
 *   - Redis 不可用时回退进程内 Map
 *   - Redis key 对标识符做 SHA-256, 避免用户名出现在键名中
 * ============================================================================
 */

import crypto from 'node:crypto'
import { config } from '../config'
import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'
import logger from './logger'
import { getRedis } from './redis'

interface LocalFailEntry {
  count: number
  windowExpiresAt: number
  lockUntil: number
}

const local = new Map<string, LocalFailEntry>()
/** 本地回退实现的容量上限, 避免攻击者用大量唯一用户名造成内存膨胀 */
const LOCAL_MAX_ENTRIES = 10_000
let redisWarned = false

function hashIdentifier(identifier: string): string {
  return crypto.createHash('sha256').update(identifier).digest('hex').slice(0, 32)
}

function failKey(identifier: string): string {
  return `${config.redisKeyPrefix}auth:fail:${hashIdentifier(identifier)}`
}

function lockKey(identifier: string): string {
  return `${config.redisKeyPrefix}auth:lock:${hashIdentifier(identifier)}`
}

function warnRedisOnce(err: unknown): void {
  if (redisWarned) return
  redisWarned = true
  logger.warn({ err }, '登录失败计数 Redis 操作失败, 回退进程内实现')
}

/** 本地 Map 容量保护: 先清过期项, 仍超限则淘汰最旧项 */
function pruneLocal(now: number): void {
  if (local.size <= LOCAL_MAX_ENTRIES) return
  for (const [key, entry] of local) {
    if (entry.windowExpiresAt <= now && entry.lockUntil <= now) local.delete(key)
  }
  while (local.size > LOCAL_MAX_ENTRIES) {
    const oldest = local.keys().next().value
    if (oldest === undefined) break
    local.delete(oldest)
  }
}

/**
 * 登录前检查: 已锁定则抛 429 业务异常
 */
export async function assertLoginAllowed(identifier: string): Promise<void> {
  const now = Date.now()

  const redis = getRedis()
  if (redis) {
    try {
      if ((await redis.exists(lockKey(identifier))) === 1) {
        throw loginLockedException()
      }
      return
    } catch (err) {
      if (err instanceof BizException) throw err
      warnRedisOnce(err)
    }
  }

  const entry = local.get(identifier)
  if (entry) {
    if (entry.lockUntil > now) throw loginLockedException()
    // 锁定结束或计数窗口已过: 清理本地条目, 防止长期占用内存
    if (entry.lockUntil !== 0 || entry.windowExpiresAt <= now) {
      local.delete(identifier)
    }
  }
}

/**
 * 记录一次登录失败; 达到阈值后锁定
 */
export async function recordLoginFailure(identifier: string): Promise<void> {
  const now = Date.now()

  const redis = getRedis()
  if (redis) {
    try {
      const key = failKey(identifier)
      const count = await redis.incr(key)
      if (count === 1) await redis.pexpire(key, config.loginFailureWindowMs)
      if (count >= config.loginMaxFailures) {
        await redis.set(lockKey(identifier), '1', 'PX', config.loginLockMs)
        await redis.del(key)
      }
      return
    } catch (err) {
      warnRedisOnce(err)
    }
  }

  const entry = local.get(identifier)
  if (!entry || entry.windowExpiresAt <= now) {
    local.set(identifier, {
      count: 1,
      windowExpiresAt: now + config.loginFailureWindowMs,
      lockUntil: config.loginMaxFailures <= 1 ? now + config.loginLockMs : 0,
    })
    pruneLocal(now)
    return
  }

  entry.count += 1
  if (entry.count >= config.loginMaxFailures) {
    entry.lockUntil = now + config.loginLockMs
    entry.count = 0
    entry.windowExpiresAt = now + config.loginFailureWindowMs
  }
}

/**
 * 登录成功后清除失败计数与锁定
 */
export async function resetLoginFailures(identifier: string): Promise<void> {
  local.delete(identifier)
  const redis = getRedis()
  if (!redis) return
  try {
    await redis.del(failKey(identifier), lockKey(identifier))
  } catch (err) {
    warnRedisOnce(err)
  }
}

function loginLockedException(): BizException {
  const minutes = Math.max(1, Math.ceil(config.loginLockMs / 60_000))
  return new BizException(
    ErrorCode.RATE_LIMIT,
    `登录失败次数过多，请 ${minutes} 分钟后再试`,
  )
}

/** 仅用于测试: 清空进程内状态 */
export function resetLoginGuardForTest(): void {
  local.clear()
}
