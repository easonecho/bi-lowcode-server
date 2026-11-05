/**
 * ============================================================================
 * BI 低代码平台 - 租户信息缓存
 * ============================================================================
 * 每个已认证请求都要确认租户存在且处于启用/未过期状态。
 * 这里做 60s 进程内缓存, 并在租户更新/停用后主动失效, 避免每请求多一次 DB 查询。
 * ============================================================================
 */

import { prisma } from '../config/prisma'

export interface TenantInfo {
  id: number
  code: string
  name: string
  status: number
  deleted: boolean
  expiredAt: Date | null
  maxUsers: number | null
}

interface TenantInfoEntry {
  info: TenantInfo | null
  expiresAt: number
}

const TTL = 60 * 1000
const cache = new Map<number, TenantInfoEntry>()

/** 租户是否可用: 存在、未删除、已启用且未过期 */
export function isTenantActive(info: TenantInfo | null | undefined, now = Date.now()): boolean {
  if (!info) return false
  if (info.deleted || info.status !== 1) return false
  if (info.expiredAt && info.expiredAt.getTime() <= now) return false
  return true
}

/** 读取租户信息 (带缓存); 不存在时缓存 null, 防止无效 tenantId 反复打库 */
export async function getTenantInfo(tenantId: number): Promise<TenantInfo | null> {
  const hit = cache.get(tenantId)
  if (hit && hit.expiresAt > Date.now()) return hit.info

  const row = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      deleted: true,
      expiredAt: true,
      maxUsers: true,
    },
  })
  const info: TenantInfo | null = row ? { ...row } : null
  cache.set(tenantId, { info, expiresAt: Date.now() + TTL })
  return info
}

/** 租户资料/状态变更后主动失效 */
export function invalidateTenantCache(tenantId: number): void {
  cache.delete(tenantId)
}

/** 仅用于测试 */
export function resetTenantCacheForTest(): void {
  cache.clear()
}
