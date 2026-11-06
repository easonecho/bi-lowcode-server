/**
 * ============================================================================
 * BI 低代码平台 - RBAC 权限控制中间件
 * ============================================================================
 * 权限判断以角色编码 + 权限码为准, 不再硬编码 roleId=1 作为超级管理员:
 *   - requireAdmin: 任意启用角色 code=ADMIN 即视为管理员
 *   - requirePermission: 合并用户全部角色的权限码后判断, '*' 代表全部权限
 *
 * 用法:
 *   router.get('/users', requireAdmin, userController.list)
 *   router.delete('/users/:id', requirePermission('user:delete'), ...)
 * ============================================================================
 */

import { Context, Next } from 'koa'
import { BizException } from '../utils/biz-error'
import { getRoleInfo, type RoleInfo } from '../utils/role-cache'

/** 管理员角色编码 (种子数据固定为 ADMIN, 不再依赖自增 ID) */
export const ADMIN_ROLE_CODE = 'ADMIN'

/** 平台租户 ID: 只有平台租户的管理员可以创建/管理其他租户 */
export const PLATFORM_TENANT_ID = 1

/** 兼容旧代码的角色 ID 常量 (新代码请使用 ADMIN_ROLE_CODE / 权限码) */
export const RoleId = {
  ADMIN: 1,
  USER: 2,
} as const

type UserLike = {
  userId: number
  roleId: number
  roleIds?: number[]
  tenantId?: number
}

/** 读取用户全部角色信息 (JWT 中的 roleIds 已包含主角色, 这里再做去重兜底) */
async function loadUserRoles(user: UserLike): Promise<RoleInfo[]> {
  const ids = Array.from(
    new Set([user.roleId, ...(Array.isArray(user.roleIds) ? user.roleIds : [])].filter(Boolean)),
  )
  return Promise.all(ids.map((id) => getRoleInfo(id)))
}

/** 管理员判定: 任一启用角色 code=ADMIN 或拥有通配权限 '*' */
function isAdmin(roles: RoleInfo[]): boolean {
  return roles.some(
    (r) => !r.deleted && (r.code === ADMIN_ROLE_CODE || r.permissions.includes('*')),
  )
}

/**
 * 角色校验中间件: 仅允许指定角色ID访问 (保留给按数值角色ID配置的旧接口)
 * @param roles 允许的角色ID列表
 */
export function requireRole(...roles: number[]) {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user = ctx.state?.user as UserLike | undefined
    if (!user) {
      throw BizException.unauthorized()
    }

    if (!roles.includes(user.roleId)) {
      throw BizException.forbidden('权限不足, 无法执行此操作')
    }

    await next()
  }
}

/**
 * 仅管理员可访问 (按角色编码判定, 避免 roleId=1 硬编码在自定义角色体系中失效)
 */
export async function requireAdmin(ctx: Context, next: Next): Promise<void> {
  const user = ctx.state?.user as UserLike | undefined
  if (!user) {
    throw BizException.unauthorized()
  }

  const roles = await loadUserRoles(user)
  if (!isAdmin(roles)) {
    throw BizException.forbidden('仅管理员可访问')
  }

  await next()
}

/**
 * 平台管理员: 平台租户内的管理员才可创建/管理其他租户。
 * 普通租户的管理员只能管理本租户内的用户/角色/资源, 防止越权开通租户。
 */
export async function requirePlatformAdmin(ctx: Context, next: Next): Promise<void> {
  const user = ctx.state?.user as UserLike | undefined
  if (!user) {
    throw BizException.unauthorized()
  }
  const roles = await loadUserRoles(user)
  if (!isAdmin(roles)) {
    throw BizException.forbidden('仅管理员可访问')
  }
  if (user.tenantId !== PLATFORM_TENANT_ID) {
    throw BizException.forbidden('仅平台租户管理员可管理租户')
  }

  await next()
}

/**
 * 权限校验中间件: 基于 Role.permissions 字段
 * 权限格式: 'module:action', 如 'system:user:list', 'datasource:create'
 * 通配符: '*' 表示所有权限; 角色编码 ADMIN 同样视为超管
 * 多角色: 用户任一启用角色拥有目标权限即放行
 */
export function requirePermission(permission: string) {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user = ctx.state?.user as UserLike | undefined
    if (!user) {
      throw BizException.unauthorized()
    }

    // 查询角色权限 (60s 进程内缓存, 权限变更时主动失效)
    const roles = await loadUserRoles(user)
    const active = roles.filter((r) => !r.deleted)
    if (active.length === 0) {
      throw BizException.forbidden('账号所属角色已被禁用，请联系管理员')
    }

    if (!isAdmin(active) && !active.some((r) => r.permissions.includes(permission))) {
      throw BizException.forbidden(`缺少权限: ${permission}`)
    }

    await next()
  }
}

/**
 * 任一权限校验中间件: 命中 permissions 中任意一个即放行
 * 适用于多个页面共用的下拉/树形接口, 避免为一个查询接口重复授权
 */
export function requireAnyPermission(permissions: string[]) {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user = ctx.state?.user as UserLike | undefined
    if (!user) {
      throw BizException.unauthorized()
    }

    const roles = await loadUserRoles(user)
    const active = roles.filter((r) => !r.deleted)
    if (active.length === 0) {
      throw BizException.forbidden('账号所属角色已被禁用，请联系管理员')
    }

    const granted =
      isAdmin(active) || active.some((r) => permissions.some((p) => r.permissions.includes(p)))
    if (!granted) {
      throw BizException.forbidden(`缺少权限: ${permissions.join(' 或 ')}`)
    }

    await next()
  }
}

/**
 * 资源归属校验: 确保用户只能操作自己创建的资源
 * @param getResourceOwnerId 通过资源ID获取创建者ID的函数
 */
export function requireOwner(getResourceOwnerId: (ctx: Context) => Promise<number>) {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user = ctx.state?.user as UserLike | undefined
    if (!user) {
      throw BizException.unauthorized()
    }

    // 管理员/通配权限角色可操作所有资源
    const roles = await loadUserRoles(user)
    if (isAdmin(roles)) {
      await next()
      return
    }

    const ownerId = await getResourceOwnerId(ctx)
    if (ownerId !== user.userId) {
      throw BizException.forbidden('无权操作他人的资源')
    }

    await next()
  }
}
