/**
 * ============================================================================
 * BI 低代码平台 - 用户令牌版本 (tokenVersion) 缓存
 * ============================================================================
 * 用途:
 *   - 登录/刷新时把 tokenVersion 写入 JWT
 *   - 认证中间件每次请求校验 JWT 中的版本是否仍为最新
 *   - 用户被禁用/删除/改密/改角色时 bump, 已签发 access token 立即失效
 *
 * 性能:
 *   - 进程内 L1 缓存 (默认 30s) + Redis L2, 避免每请求查库
 *   - bump 时同步刷新两级缓存, 多实例可立即生效
 * ============================================================================
 */

import { config } from '../config'
import { prisma } from '../config/prisma'
import logger from './logger'
import { getRedis } from './redis'

/** 无效版本: 用户不存在 / 已删除 / 已禁用, 任何 token 都不可通过 */
export const INVALID_TOKEN_VERSION = -1

interface LocalEntry {
  version: number
  expiresAt: number
}

const local = new Map<number, LocalEntry>()
let redisWarned = false

function cacheKey(userId: number): string {
  return `${config.redisKeyPrefix}auth:ver:${userId}`
}

function writeLocal(userId: number, version: number, ttlMs = config.authVersionTtlMs): void {
  local.set(userId, { version, expiresAt: Date.now() + ttlMs })
  // 简单容量保护: 超限时清理已过期项与最旧项
  if (local.size > 5000) {
    const now = Date.now()
    for (const [id, entry] of local) {
      if (entry.expiresAt <= now) local.delete(id)
    }
    while (local.size > 5000) {
      const oldest = local.keys().next().value
      if (oldest === undefined) break
      local.delete(oldest)
    }
  }
}

async function writeRedis(userId: number, version: number): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  try {
    await redis.set(cacheKey(userId), String(version), 'PX', config.authVersionTtlMs)
  } catch (err) {
    if (!redisWarned) {
      redisWarned = true
      logger.warn({ err }, 'tokenVersion Redis 写入失败, 仅使用进程内缓存')
    }
  }
}

/**
 * 读取用户当前令牌版本
 * - 返回 INVALID_TOKEN_VERSION 表示账号不可用 (不存在/已删除/已禁用)
 * - 数据库异常向上抛出, 由全局错误中间件处理 (不静默放行)
 */
export async function getAuthVersion(userId: number): Promise<number> {
  const hit = local.get(userId)
  if (hit && hit.expiresAt > Date.now()) return hit.version

  const redis = getRedis()
  if (redis) {
    try {
      const raw = await redis.get(cacheKey(userId))
      if (raw !== null) {
        const version = Number(raw)
        if (Number.isFinite(version)) {
          writeLocal(userId, version)
          return version
        }
      }
    } catch (err) {
      if (!redisWarned) {
        redisWarned = true
        logger.warn({ err }, 'tokenVersion Redis 读取失败, 回退数据库')
      }
    }
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { tokenVersion: true, deleted: true, status: true },
  })

  if (!user || user.deleted || user.status === 0) {
    writeLocal(userId, INVALID_TOKEN_VERSION)
    await writeRedis(userId, INVALID_TOKEN_VERSION)
    return INVALID_TOKEN_VERSION
  }

  const version = user.tokenVersion ?? 0
  writeLocal(userId, version)
  await writeRedis(userId, version)
  return version
}

/**
 * 递增令牌版本, 令该用户所有已签发的 access/refresh token 失效
 * @returns 新版本号
 */
export async function bumpAuthVersion(userId: number): Promise<number> {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
    select: { tokenVersion: true },
  })
  const version = updated.tokenVersion
  writeLocal(userId, version)
  await writeRedis(userId, version)
  logger.info({ userId, tokenVersion: version }, '用户令牌版本已更新')
  return version
}

/** 清除缓存 (测试/用户恢复等场景) */
export function clearAuthVersionCache(userId: number): void {
  local.delete(userId)
  const redis = getRedis()
  if (redis) {
    redis.del(cacheKey(userId)).catch(() => {})
  }
}

/** 仅用于测试: 清空进程内缓存 */
export function resetAuthVersionCacheForTest(): void {
  local.clear()
}
