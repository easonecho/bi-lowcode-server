/**
 * ============================================================================
 * BI 低代码平台 - 角色信息缓存 (权限 + 数据范围类型)
 * ============================================================================
 * 每个受保护请求上:
 *   - tenantContext 中间件查 role.dsType/deleted
 *   - requirePermission 中间件查 role.permissions
 * 高频接口下同一请求会重复查 role 两次。这里合并为一条 60s 进程内缓存,
 * 并在角色权限/数据范围变更时主动失效 (role.service 调用 invalidate)。
 * ============================================================================
 */

import { config } from '../config'
import { prisma } from '../config/prisma'

export interface RoleInfo {
  /** 权限编码列表 */
  permissions: string[]
  /** 数据范围类型 (all/self/dept/... 由 Role.dsType 决定) */
  dsType: string
  /** 角色编码 (ADMIN/USER/...), 用于替代硬编码 roleId=1 的超管判定 */
  code: string
  /** 角色是否已删除 (fail-closed) */
  deleted: boolean
}

interface RoleInfoEntry {
  info: RoleInfo
  expiresAt: number
}

const cache = new Map<number, RoleInfoEntry>()

function normalizePermissions(perms: unknown): string[] {
  if (!perms) return []
  if (Array.isArray(perms)) return perms.map(String)
  if (typeof perms === 'string') {
    try {
      const parsed = JSON.parse(perms)
      return Array.isArray(parsed) ? parsed.map(String) : [perms]
    } catch {
      return [perms]
    }
  }
  return []
}

/**
 * 读取角色信息 (带缓存)。
 * 角色不存在时返回 deleted=true, 由调用方 fail-closed 拒绝访问。
 */
export async function getRoleInfo(roleId: number): Promise<RoleInfo> {
  const hit = cache.get(roleId)
  if (hit && hit.expiresAt > Date.now()) return hit.info

  const role = await prisma.role.findUnique({
    where: { id: roleId },
    select: { permissions: true, dsType: true, code: true, deleted: true },
  })
  const info: RoleInfo = role
    ? {
        permissions: normalizePermissions(role.permissions),
        dsType: role.dsType || 'self',
        code: role.code || '',
        deleted: Boolean(role.deleted),
      }
    : { permissions: [], dsType: 'self', code: '', deleted: true }

  cache.set(roleId, { info, expiresAt: Date.now() + config.rolePermissionTtlMs })
  return info
}

/**
 * 读取角色权限 (带缓存)
 */
export async function getRolePermissions(roleId: number): Promise<string[]> {
  return (await getRoleInfo(roleId)).permissions
}

/** 角色权限/状态变更后主动失效 */
export function invalidateRolePermissionCache(roleId: number): void {
  cache.delete(roleId)
}

/** 仅用于测试 */
export function resetRolePermissionCacheForTest(): void {
  cache.clear()
}
