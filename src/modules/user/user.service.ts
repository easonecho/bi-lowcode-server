/**
 * 用户模块 Service
 * P0/P1 修复: 不能删除自己 + 密码 hash + 用户唯一性检查 + 管理员接口需 RBAC
 */
import bcrypt from 'bcryptjs'
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import { getTenantId, getAuditUsername } from '../../utils/request-context'
import logger from '../../utils/logger'
import { prismaTransaction } from '../../utils/base-service'
import { bumpAuthVersion } from '../../utils/auth-version'
import { invalidateUserDatasetCache } from '../../utils/cache'
import { invalidateUserMetadata } from '../../utils/metadata-cache'
import { signUploadUrl } from '../../utils/upload-url'
import { tenantService } from '../tenant/tenant.service'
import { CreateUserInput, UpdateUserInput } from './user.dto'

// 响应不含 password; 头像等上传资源转为签名 URL
function toVO(u: any) {
  if (!u) return u
  const { password: _password, ...rest } = u
  if (rest.avatar) rest.avatar = signUploadUrl(rest.avatar)
  return rest
}

/**
 * 用户角色/状态变更后清理权限相关缓存:
 * - 数据集结果缓存 (L1 + Redis L2)
 * - 行级/列级/distinct 权限元数据缓存
 * 令牌版本 bump 只让旧 token 失效, 这里确保换角色后不会命中旧权限的数据。
 */
function invalidateUserPermissionCaches(userId: number, tenantId: number): void {
  invalidateUserDatasetCache(tenantId, userId)
  invalidateUserMetadata(tenantId, userId)
}

/**
 * 替换用户角色: 主角色与 user_roles 并集只保留新角色。
 * 旧实现只 upsert 新角色, collectRoleIds 仍会把历史角色并集写进 JWT,
 * 导致已收回的角色继续生效, 同时残留的 user_roles 行会阻止角色删除。
 */
function replaceUserRole(id: number, roleId: number, extra: Partial<UpdateUserInput> = {}) {
  return prismaTransaction(async (tx) => {
    await tx.userRole.deleteMany({ where: { userId: id, roleId: { not: roleId } } })
    const user = await tx.user.update({
      where: { id },
      data: { ...extra, roleId, updateBy: getAuditUsername() },
    })
    await tx.userRole.upsert({
      where: { userId_roleId: { userId: id, roleId } },
      update: {},
      create: { userId: id, roleId },
    })
    return user
  })
}

export async function list(q: {
  page?: number
  pageSize?: number
  keyword?: string
  roleId?: number
  status?: number
}) {
  const { page, pageSize, skip, take } = parsePagination(q)
  const where: any = { tenantId: getTenantId() }
  if (q.keyword) {
    where.OR = [
      { username: { contains: q.keyword } },
      { nickname: { contains: q.keyword } },
      { email: { contains: q.keyword } },
    ]
  }
  if (q.roleId !== undefined) where.roleId = q.roleId
  if (q.status !== undefined) where.status = q.status
  where.deleted = false

  const result = await paginate(prisma.user as any, {
    where,
    include: { role: { select: { id: true, name: true, code: true } } },
    orderBy: { createdAt: 'desc' },
    page,
    pageSize,
    skip,
    take,
  })
  return {
    list: result.list.map(toVO),
    total: result.total,
    page: result.page,
    pageSize: result.pageSize,
    totalPages: result.totalPages,
  }
}

export async function getById(id: number) {
  // 🔑 多租户隔离: 不能通过 ID 猜测读取其他租户的用户
  const u = await prisma.user.findFirst({
    where: { id, tenantId: getTenantId() },
    include: { role: true },
  })
  if (!u) throw BizException.notFound(ErrorCode.USER_NOT_FOUND)
  if (u.deleted) throw BizException.notFound(ErrorCode.USER_NOT_FOUND)
  return toVO(u)
}

/** 校验角色属于当前租户, 阻止跨租户角色引用造成权限越界 */
async function assertRoleInTenant(roleId: number, tenantId = getTenantId()): Promise<void> {
  const role = await prisma.role.findFirst({
    where: { id: roleId, tenantId, deleted: false },
    select: { id: true },
  })
  if (!role) throw new BizException(ErrorCode.ROLE_NOT_FOUND)
}

/** 创建用户 (管理员接口) */
export async function create(input: CreateUserInput, creatorId: number) {
  const tenantId = getTenantId()
  await tenantService.assertCanAddUser(tenantId)
  const existing = await prisma.user.findFirst({
    where: { tenantId, username: input.username },
  })
  if (existing) throw new BizException(ErrorCode.USER_ALREADY_EXISTS)

  // 未指定角色时使用当前租户的 USER 角色, 不再依赖全局 roleId=2
  let roleId = input.roleId
  if (!roleId) {
    const defaultRole = await prisma.role.findFirst({
      where: { tenantId, code: 'USER', deleted: false },
      select: { id: true },
    })
    if (!defaultRole) throw BizException.forbidden('租户未初始化默认角色，请联系管理员')
    roleId = defaultRole.id
  }
  await assertRoleInTenant(roleId, tenantId)

  const hashedPassword = await bcrypt.hash(input.password, 10)

  const user = await prisma.user.create({
    data: {
      username: input.username,
      password: hashedPassword,
      email: input.email,
      phone: input.phone,
      nickname: input.nickname,
      avatar: input.avatar,
      roleId,
      status: input.status,
      tenantId,
      createBy: getAuditUsername(),
    },
  })
  await prisma.userRole.create({ data: { userId: user.id, roleId } }).catch((e: any) => {
    if (e?.code !== 'P2002') throw e
  })
  logger.info({ id: user.id, by: creatorId }, '创建用户')
  return toVO(user)
}

export async function update(id: number, input: UpdateUserInput) {
  await getById(id)
  if (input.roleId !== undefined) await assertRoleInTenant(input.roleId)
  // 角色变更与编辑字段放在同一事务内, 同时清掉旧 UserRole, 避免历史角色继续生效
  const updated =
    input.roleId !== undefined
      ? await replaceUserRole(id, input.roleId, input)
      : await prisma.user.update({
          where: { id },
          data: { ...input, updateBy: getAuditUsername() } as any,
        })
  // 状态/角色变更后, 旧 token 立即失效, 并清理该用户的权限缓存
  if (input.status !== undefined || input.roleId !== undefined) {
    await bumpAuthVersion(id)
    invalidateUserPermissionCaches(id, getTenantId())
  }
  logger.info({ id }, '更新用户')
  return toVO(updated)
}

/**
 * 删除用户: 不能删除自己, 事务安全
 */
export async function remove(id: number, operatorUserId: number) {
  if (operatorUserId === id) {
    throw new BizException(ErrorCode.USER_CANNOT_DELETE_SELF)
  }
  // 复用 getById 完成租户归属校验
  await getById(id)
  await prismaTransaction(async (tx) => {
    const u = await tx.user.findUnique({ where: { id } })
    if (!u) throw BizException.notFound(ErrorCode.USER_NOT_FOUND)
    await tx.user.update({ where: { id }, data: { deleted: true } })
  })
  // 删除后旧 token 立即失效, 并清理残留权限缓存
  await bumpAuthVersion(id)
  invalidateUserPermissionCaches(id, getTenantId())
  logger.info({ id, operatorUserId }, '删除用户')
}

export async function changeRole(id: number, roleId: number) {
  await getById(id)
  await assertRoleInTenant(roleId)
  // 事务内完成「移除旧角色 + 更新主角色 + 补齐新角色」, 避免残留旧 UserRole
  const u = await replaceUserRole(id, roleId)
  // 角色变更后旧 token 立即失效, 并清理该用户的权限缓存
  await bumpAuthVersion(id)
  invalidateUserPermissionCaches(id, getTenantId())
  logger.info({ id, roleId }, '变更用户角色')
  return toVO(u)
}

/**
 * 管理员重置用户密码
 * - 校验目标用户存在且未删除（getById 已处理）
 * - 日志只记录操作人与目标 id，不记录密码明文/密文
 */
export async function resetPassword(id: number, password: string, operatorId: number) {
  await getById(id)
  const hashedPassword = await bcrypt.hash(password, 10)
  const updated = await prisma.user.update({
    where: { id },
    data: { password: hashedPassword, updateBy: getAuditUsername() },
  })
  // 改密后旧 token 立即失效
  await bumpAuthVersion(id)
  logger.info({ id, operatorId }, '重置用户密码')
  return toVO(updated)
}

export const userService = {
  list,
  getById,
  create,
  update,
  remove,
  changeRole,
  resetPassword,
}
