/**
 * ============================================================================
 * BI 低代码平台 - Token 黑名单 (L1 内存 + L2 Redis)
 * ============================================================================
 * 设计说明:
 *   - Redis 就绪: 黑名单写入 Redis 并带 TTL (随 token 过期自动清理), 多实例共享
 *   - Redis 不可用: 回退进程内 Map, 与旧行为一致
 *   - 本地 Map 同时作为写缓存: 本进程拉黑的 token 立即生效, 无需等待 Redis 往返
 *   - 黑名单仅针对"仍未过期但被主动作废"的 token (登出 / 改密码 / 管理员踢人)
 *   - 已经过期的 token 由 JWT verifyToken 自动拒绝, 无需入黑名单
 * ============================================================================
 */

import { config } from '../config'
import logger from './logger'
import { getRedis } from './redis'

/** 黑名单条目: key = token (或 jti), value = 过期时间戳 (毫秒) */
const blacklist = new Map<string, number>()

/**
 * 本地"未拉黑"负缓存: key = token, value = 可信截止时间
 * 认证链路每请求都会 isTokenBlacklisted, 命中的负缓存可显著减少 Redis EXISTS 次数。
 * TTL 取较小值, 保证其他实例拉黑后本实例最迟 5s 内生效。
 */
const notBlacklisted = new Map<string, number>()
const NEGATIVE_CACHE_TTL_MS = 5_000

/** 后台清理周期 (毫秒) */
const CLEANUP_INTERVAL_MS = 30 * 1000

/** 最长保留时间: 防止异常调用导致内存/Redis 无限膨胀 */
const MAX_TTL_MS = 24 * 60 * 60 * 1000

let redisWarned = false
function warnRedisOnce(err: unknown, action: string): void {
  if (redisWarned) return
  redisWarned = true
  logger.warn({ err, action }, 'Token 黑名单 Redis 操作失败, 仅使用进程内黑名单')
}

function redisKey(token: string): string {
  return `${config.redisKeyPrefix}token:bl:${token}`
}

/**
 * 判断 token 是否被拉黑 (黑名单中且未过期)
 * Redis 就绪时以 Redis 为准, 保证多实例一致
 */
export async function isTokenBlacklisted(token: string): Promise<boolean> {
  if (!token) return false

  const expireAt = blacklist.get(token)
  if (expireAt !== undefined) {
    if (expireAt > Date.now()) return true
    blacklist.delete(token)
  }

  // 负缓存命中: 最近 5s 内确认过不在黑名单, 直接放行
  const negativeUntil = notBlacklisted.get(token)
  if (negativeUntil !== undefined && negativeUntil > Date.now()) return false
  if (negativeUntil !== undefined) notBlacklisted.delete(token)

  const redis = getRedis()
  if (!redis) return false
  try {
    const exists = (await redis.exists(redisKey(token))) === 1
    if (!exists) {
      notBlacklisted.set(token, Date.now() + NEGATIVE_CACHE_TTL_MS)
    }
    return exists
  } catch (err) {
    warnRedisOnce(err, 'exists')
    return false
  }
}

/**
 * 把 token 加入黑名单
 * @param token 完整 JWT 字符串
 * @param expireAtMs 过期时间戳 (毫秒), 默认当前时间 + 24 小时兜底
 *   调用方应传入 JWT 自身的 exp * 1000 (如果能拿到), 以便尽早被清理
 */
export function blacklistToken(token: string, expireAtMs?: number): void {
  if (!token) return
  const now = Date.now()
  const expire = Math.min(expireAtMs ?? now + MAX_TTL_MS, now + MAX_TTL_MS)
  if (expire <= now) return // 已过期, JWT 校验本身会拒绝

  blacklist.set(token, expire)
  notBlacklisted.delete(token)

  const redis = getRedis()
  if (!redis) return
  redis.set(redisKey(token), '1', 'PX', Math.max(1, expire - now)).catch((err) => {
    warnRedisOnce(err, 'set')
  })
}

/**
 * 批量把多组 {token, expireAtMs} 加入黑名单 (管理员批量踢人 / 改密码踢所有设备时用)
 */
export function blacklistTokens(entries: Array<{ token: string; expireAtMs?: number }>): void {
  for (const e of entries) blacklistToken(e.token, e.expireAtMs)
}

/**
 * 手动清理所有已过期的黑名单条目 (也被定时器周期执行)
 * Redis 条目由 TTL 自动过期, 无需在此处理
 */
export function purgeExpired(): number {
  let removed = 0
  const now = Date.now()
  // Map#forEach 允许遍历时 delete (ES2015 spec)
  blacklist.forEach((expireAt, key) => {
    if (expireAt <= now) {
      blacklist.delete(key)
      removed++
    }
  })
  // 同步清理过期的负缓存
  notBlacklisted.forEach((until, key) => {
    if (until <= now) notBlacklisted.delete(key)
  })
  if (removed > 0) {
    logger.trace({ removed, remaining: blacklist.size }, 'token blacklist gc')
  }
  return removed
}

/**
 * 当前黑名单大小 (仅本进程内存条目, 用于监控 / debug)
 */
export function blacklistSize(): number {
  return blacklist.size
}

/**
 * 启动后台清理定时器 (仅启动一次, app bootstrap 时调用)
 */
let __timerStarted = false
export function startBlacklistGc(): void {
  if (__timerStarted) return
  __timerStarted = true
  setInterval(purgeExpired, CLEANUP_INTERVAL_MS).unref?.()
  logger.info({ intervalMs: CLEANUP_INTERVAL_MS }, 'token blacklist gc started')
}
