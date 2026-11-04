/**
 * @deprecated 权限中间件已统一到 middleware/role.ts (requirePermission / requireAdmin)。
 * 这里仅为兼容旧引用保留, 不再硬编码 roleId=1:
 * 超管判定改为「启用角色 code=ADMIN 或拥有 '*' 权限」, 与 role.ts 保持一致。
 */
import { Context, Next } from 'koa'
import { BizException } from '../utils/biz-error'
import { ErrorCode } from '../constants/error-code'
import { getRequestContext } from '../utils/request-context'
import { getRoleInfo } from '../utils/role-cache'

async function isSuper(ctx: Context): Promise<boolean> {
  const user = ctx.state.user as { roleId?: number; roleIds?: number[] } | undefined
  if (!user) return false
  const ids = Array.from(
    new Set([user.roleId, ...(Array.isArray(user.roleIds) ? user.roleIds : [])].filter(Boolean)),
  ) as number[]
  if (ids.length === 0) return false
  const roles = await Promise.all(ids.map((id) => getRoleInfo(id)))
  return roles.some((r) => !r.deleted && (r.code === 'ADMIN' || r.permissions.includes('*')))
}

export function requirePerms(...perms: string[]) {
  return async (ctx: Context, next: Next) => {
    if (await isSuper(ctx)) return next()
    const rc = getRequestContext()
    const set = new Set<string>(rc?.perms ?? [])
    for (const p of perms) {
      if (!set.has(p)) throw new BizException(ErrorCode.FORBIDDEN, `缺少权限: ${p}`)
    }
    return next()
  }
}

export function requireAnyPerms(perms: string[]) {
  return async (ctx: Context, next: Next) => {
    if (await isSuper(ctx)) return next()
    const rc = getRequestContext()
    const set = new Set<string>(rc?.perms ?? [])
    const hit = perms.some((p) => set.has(p))
    if (!hit) throw new BizException(ErrorCode.FORBIDDEN, `缺少任一权限: ${perms.join('/')}`)
    return next()
  }
}
