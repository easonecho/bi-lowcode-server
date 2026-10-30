/**
 * ============================================================================
 * BI 低代码平台 - 在线用户跟踪器 (P2-4)
 * ============================================================================
 * 在线用户表, 用于系统监控页展示当前活跃用户。
 * 设计:
 *   - Redis 就绪: 以 Redis Hash 为共享数据源, 多实例看到同一份在线列表
 *   - Redis 不可用: 纯进程内 Map, 与旧行为一致
 *   - L1 本地 Map 始终维护: 供同步计数 / 踢人 / Redis 异常时降级
 *   - 30 分钟无活动自动清除 (Redis 中通过读取时 HDEL 惰性清理)
 *   - 定时 (10s) 从 Redis 同步快照到本地, 保证无 Redis 时数据仍热且计数一致
 * ============================================================================
 */
import { config } from '../config'
import logger from './logger'
import { getRedis } from './redis'
import type { JwtPayload } from './jwt'

export interface OnlineUser {
  userId: number
  username: string
  nickname?: string
  roleId: number
  loginAt: Date
  lastActiveAt: Date
  ip: string
}

/** 跟踪入参: 在 JwtPayload 基础上可选携带 nickname */
export type TrackUserInput = JwtPayload & { nickname?: string }

const onlineMap = new Map<number, OnlineUser>()
const TIMEOUT_MS = 30 * 60 * 1000 // 30 分钟
const SYNC_INTERVAL_MS = 10 * 1000 // Redis -> 本地快照同步周期

/** Redis 快照中的在线用户数, 供同步 getOnlineCount 使用 */
let snapshotCount = 0
let hasSnapshot = false

let redisWarned = false
function warnRedisOnce(err: unknown, action: string): void {
  if (redisWarned) return
  redisWarned = true
  logger.warn({ err, action }, '在线用户 Redis 操作失败, 使用本地数据')
}

function redisHashKey(): string {
  return `${config.redisKeyPrefix}online:users`
}

/** Date -> JSON 序列化 */
function serialize(user: OnlineUser): string {
  return JSON.stringify({
    ...user,
    loginAt: user.loginAt.toISOString(),
    lastActiveAt: user.lastActiveAt.toISOString(),
  })
}

/** JSON -> OnlineUser (字段异常时返回 null) */
function deserialize(raw: string): OnlineUser | null {
  try {
    const obj = JSON.parse(raw)
    if (typeof obj?.userId !== 'number') return null
    return {
      userId: obj.userId,
      username: String(obj.username ?? ''),
      nickname: obj.nickname,
      roleId: Number(obj.roleId ?? 0),
      loginAt: new Date(obj.loginAt),
      lastActiveAt: new Date(obj.lastActiveAt),
      ip: String(obj.ip ?? ''),
    }
  } catch {
    return null
  }
}

/** 写入 Redis (失败不影响主流程) */
function writeRedis(user: OnlineUser): void {
  const redis = getRedis()
  if (!redis) return
  redis.hset(redisHashKey(), String(user.userId), serialize(user)).catch((err) => {
    warnRedisOnce(err, 'hset')
  })
}

/** 从 Redis 删除 (失败不影响主流程) */
function deleteRedis(userId: number): void {
  const redis = getRedis()
  if (!redis) return
  redis.hdel(redisHashKey(), String(userId)).catch((err) => {
    warnRedisOnce(err, 'hdel')
  })
}

/** 清理本地超时用户 */
function cleanupLocal(): void {
  const now = Date.now()
  for (const [userId, u] of onlineMap) {
    if (now - u.lastActiveAt.getTime() > TIMEOUT_MS) {
      onlineMap.delete(userId)
    }
  }
}

/** 登录时调用, 加入在线表 */
export function trackOnlineUser(user: TrackUserInput, ip: string): void {
  const now = new Date()
  const existing = onlineMap.get(user.userId)
  const entry: OnlineUser = existing
    ? { ...existing, lastActiveAt: now, ip }
    : {
        userId: user.userId,
        username: user.username,
        nickname: user.nickname,
        roleId: user.roleId,
        loginAt: now,
        lastActiveAt: now,
        ip,
      }
  onlineMap.set(user.userId, entry)
  writeRedis(entry)
}

/** 登出时调用, 移出在线表 */
export function removeOnlineUser(userId: number): void {
  onlineMap.delete(userId)
  deleteRedis(userId)
}

/** 请求级刷新 (中间件调用): 刷新 lastActiveAt */
export function refreshOnlineUser(userId: number, ip: string): void {
  const u = onlineMap.get(userId)
  if (!u) return
  u.lastActiveAt = new Date()
  u.ip = ip
  writeRedis(u)
}

/**
 * 获取所有在线用户 (含超时清理)
 * Redis 就绪时以 Redis 快照为准, 并用其刷新本地 L1
 */
export async function getOnlineUsers(): Promise<OnlineUser[]> {
  const redis = getRedis()
  if (redis) {
    try {
      const raw = await redis.hgetall(redisHashKey())
      const now = Date.now()
      const users: OnlineUser[] = []
      const stale: string[] = []

      for (const [field, value] of Object.entries(raw)) {
        const user = deserialize(value)
        if (!user) {
          stale.push(field)
          continue
        }
        if (now - user.lastActiveAt.getTime() > TIMEOUT_MS) {
          stale.push(field)
          continue
        }
        users.push(user)
      }

      if (stale.length > 0) {
        await redis.hdel(redisHashKey(), ...stale).catch((err) => warnRedisOnce(err, 'hdel-stale'))
      }

      // 用 Redis 快照刷新本地 L1, 保证降级/同步计数准确
      onlineMap.clear()
      for (const user of users) onlineMap.set(user.userId, user)
      snapshotCount = users.length
      hasSnapshot = true

      return users.sort((a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime())
    } catch (err) {
      warnRedisOnce(err, 'hgetall')
    }
  }

  cleanupLocal()
  snapshotCount = onlineMap.size
  hasSnapshot = true
  return Array.from(onlineMap.values()).sort(
    (a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime(),
  )
}

/**
 * 强制踢人下线
 * Redis 就绪时同时删除共享在线表, 返回 Redis 或本地是否存在过该用户
 */
export async function kickUser(userId: number): Promise<boolean> {
  const existedLocal = onlineMap.delete(userId)

  const redis = getRedis()
  if (redis) {
    try {
      const removed = await redis.hdel(redisHashKey(), String(userId))
      return existedLocal || removed > 0
    } catch (err) {
      warnRedisOnce(err, 'hdel')
    }
  }
  return existedLocal
}

/**
 * 在线用户数 (同步接口, 供 Prometheus 指标渲染)
 * Redis 就绪时返回最近一次快照计数, 否则返回本地实时计数
 */
export function getOnlineCount(): number {
  if (getRedis()) {
    if (hasSnapshot) return snapshotCount
    cleanupLocal()
    return onlineMap.size
  }
  cleanupLocal()
  return onlineMap.size
}

/** 立即从 Redis 刷新一次快照 (定时器与监控查询均可用) */
export async function syncOnlineSnapshot(): Promise<void> {
  await getOnlineUsers()
}

/**
 * 启动周期同步定时器 (仅启动一次, app bootstrap 时调用)
 * 无 Redis 时定时器只做本地超时清理, 开销可忽略
 */
let syncTimerStarted = false
export function startOnlineSync(): void {
  if (syncTimerStarted) return
  syncTimerStarted = true
  setInterval(() => {
    syncOnlineSnapshot().catch((err) => logger.warn({ err }, '在线用户快照同步失败'))
  }, SYNC_INTERVAL_MS).unref?.()
  logger.info({ intervalMs: SYNC_INTERVAL_MS }, 'online tracker sync started')
}
