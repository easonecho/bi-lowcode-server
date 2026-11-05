/**
 * ============================================================================
 * 租户模块 Service
 * ============================================================================
 * 多租户完整化: 租户 CRUD + 新租户自动初始化内置角色 (ADMIN/USER/VIEWER)。
 * 租户编码在登录时用于定位租户, 因此全局唯一且不允许修改。
 * ============================================================================
 */

import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { getAuditUsername, getTenantId } from '../../utils/request-context'
import { PLATFORM_TENANT_ID } from '../../middleware/role'
import { getTenantInfo, invalidateTenantCache, isTenantActive } from '../../utils/tenant-cache'
import type { CreateTenantInput, UpdateTenantInput } from './tenant.dto'

/** 新租户初始化时创建的内置角色 (与种子数据保持一致) */
export const BUILTIN_TENANT_ROLES = [
  {
    name: '系统管理员',
    code: 'ADMIN',
    description: '拥有系统全部权限',
    permissions: ['*'],
    dsType: 'all',
  },
  {
    name: '普通用户',
    code: 'USER',
    description: '只能查看和操作自己的资源',
    permissions: [
      'dashboard:view',
      'dashboard:create',
      'dashboard:edit',
      'chart:view',
      'chart:create',
      'chart:edit',
      'dataset:view',
      'datasource:view',
    ],
    dsType: 'oneself',
  },
  {
    name: '访客',
    code: 'VIEWER',
    description: '只能查看公开的仪表板',
    permissions: ['dashboard:view'],
    dsType: 'all',
  },
] as const

function toVO(t: {
  id: number
  code: string
  name: string
  status: number
  contact: string | null
  expiredAt: Date | null
  maxUsers: number | null
  remark: string | null
  createdAt: Date
  updatedAt: Date
}) {
  return {
    id: t.id,
    code: t.code,
    name: t.name,
    status: t.status,
    contact: t.contact,
    expiredAt: t.expiredAt,
    maxUsers: t.maxUsers,
    remark: t.remark,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  }
}

export const tenantService = {
  /** 分页查询租户 (管理员) */
  async list(input: { page?: number; pageSize?: number; keyword?: string; status?: number }) {
    const page = input.page || 1
    const pageSize = input.pageSize || 10
    const where: any = { deleted: false }
    if (input.status !== undefined) where.status = input.status
    if (input.keyword) {
      where.OR = [{ code: { contains: input.keyword } }, { name: { contains: input.keyword } }]
    }

    const [list, total] = await Promise.all([
      prisma.tenant.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.tenant.count({ where }),
    ])
    return { list: list.map(toVO), total, page, pageSize }
  },

  /** 查询租户详情 (管理员) */
  async getById(id: number) {
    const row = await prisma.tenant.findUnique({ where: { id } })
    if (!row || row.deleted) throw new BizException(ErrorCode.TENANT_NOT_FOUND)
    return toVO(row)
  },

  /**
   * 按编码定位可用租户 (登录/注册使用)。
   * 不存在 / 已删除 / 已停用 / 已到期统一抛出可读错误。
   */
  async resolveActiveTenantByCode(code: string) {
    const row = await prisma.tenant.findUnique({ where: { code } })
    const info = row
      ? {
          id: row.id,
          code: row.code,
          name: row.name,
          status: row.status,
          deleted: row.deleted,
          expiredAt: row.expiredAt,
          maxUsers: row.maxUsers,
        }
      : null
    if (!info) throw new BizException(ErrorCode.TENANT_NOT_FOUND)
    if (!isTenantActive(info)) throw new BizException(ErrorCode.TENANT_DISABLED)
    return info
  },

  /** 创建租户, 并在同一事务内初始化三个内置角色 */
  async create(input: CreateTenantInput) {
    const exists = await prisma.tenant.findUnique({ where: { code: input.code } })
    if (exists) throw new BizException(ErrorCode.TENANT_CODE_EXISTS)

    const tenant = await prisma.$transaction(async (tx: any) => {
      const row = await tx.tenant.create({
        data: {
          code: input.code,
          name: input.name,
          contact: input.contact,
          expiredAt: input.expiredAt ? new Date(input.expiredAt) : null,
          maxUsers: input.maxUsers ?? null,
          remark: input.remark,
          createBy: getAuditUsername(),
          updateBy: getAuditUsername(),
        },
      })
      await tx.role.createMany({
        data: BUILTIN_TENANT_ROLES.map((r) => ({
          ...r,
          permissions: [...r.permissions],
          tenantId: row.id,
          createBy: getAuditUsername(),
          updateBy: getAuditUsername(),
        })),
      })

      // 复制平台租户的菜单树, 让新租户管理员登录后即有可用的导航与权限码
      const platformMenus = await tx.menu.findMany({
        where: { tenantId: PLATFORM_TENANT_ID, deleted: false },
        orderBy: { id: 'asc' },
      })
      if (platformMenus.length > 0) {
        // 菜单 ID 自增, 需按父子顺序重建并记录「旧 ID -> 新 ID」映射
        const idMap = new Map<number, number>()
        const pending = platformMenus.map((m: any) => ({ ...m }))
        while (pending.length > 0) {
          const ready = pending.filter((m: any) => m.parentId === 0 || idMap.has(m.parentId))
          if (ready.length === 0) break // 数据异常(父子环)时停止, 避免死循环
          for (const m of ready) {
            const created = await tx.menu.create({
              data: {
                name: m.name,
                parentId: m.parentId === 0 ? 0 : idMap.get(m.parentId)!,
                orderNum: m.orderNum,
                path: m.path,
                component: m.component,
                query: m.query,
                isFrame: m.isFrame,
                isCache: m.isCache,
                menuType: m.menuType,
                visible: m.visible,
                status: m.status,
                perms: m.perms,
                icon: m.icon,
                tenantId: row.id,
                createBy: getAuditUsername(),
                updateBy: getAuditUsername(),
              },
            })
            idMap.set(m.id, created.id)
          }
          const readyIds = new Set(ready.map((m: any) => m.id))
          const rest = pending.filter((m: any) => !readyIds.has(m.id))
          pending.length = 0
          pending.push(...rest)
        }

        // 新租户 ADMIN 自动拥有全部菜单权限; USER/VIEWER 由管理员按需分配
        const adminRole = await tx.role.findFirst({
          where: { tenantId: row.id, code: 'ADMIN', deleted: false },
          select: { id: true },
        })
        if (adminRole) {
          await tx.roleMenu.createMany({
            data: [...idMap.values()].map((menuId) => ({ roleId: adminRole.id, menuId })),
          })
        }
      }
      return row
    })

    return toVO(tenant)
  },

  /** 更新租户资料/状态; 状态变更后立即失效租户缓存, 停用租户的在线请求会被中间件拒绝 */
  async update(id: number, input: UpdateTenantInput) {
    const row = await prisma.tenant.findUnique({ where: { id } })
    if (!row || row.deleted) throw new BizException(ErrorCode.TENANT_NOT_FOUND)
    // 平台租户是所有租户的管理入口, 禁止停用自身
    if (id === PLATFORM_TENANT_ID && input.status === 0) {
      throw BizException.forbidden('不能停用平台租户')
    }

    const data: any = { updateBy: getAuditUsername() }
    if (input.name !== undefined) data.name = input.name
    if (input.status !== undefined) data.status = input.status
    if (input.contact !== undefined) data.contact = input.contact
    if (input.expiredAt !== undefined) {
      data.expiredAt = input.expiredAt ? new Date(input.expiredAt) : null
    }
    if (input.maxUsers !== undefined) data.maxUsers = input.maxUsers
    if (input.remark !== undefined) data.remark = input.remark

    const updated = await prisma.tenant.update({ where: { id }, data })
    invalidateTenantCache(id)
    return toVO(updated)
  },

  /**
   * 用户配额校验: maxUsers 为空表示不限。
   * 在创建用户/注册前调用, 防止租户无限扩容。
   */
  async assertCanAddUser(tenantId: number) {
    const info = await getTenantInfo(tenantId)
    if (!info) throw new BizException(ErrorCode.TENANT_NOT_FOUND)
    if (info.maxUsers == null) return
    const count = await prisma.user.count({ where: { tenantId, deleted: false } })
    if (count >= info.maxUsers) {
      throw new BizException(
        ErrorCode.TENANT_USER_LIMIT,
        `租户用户数已达上限（${info.maxUsers}），请联系平台管理员调整配额`,
      )
    }
  },

  /** 当前登录租户自身信息 (任意登录用户) */
  async getCurrent() {
    const info = await getTenantInfo(getTenantId())
    if (!info || info.deleted) throw new BizException(ErrorCode.TENANT_NOT_FOUND)
    return {
      id: info.id,
      code: info.code,
      name: info.name,
      status: info.status,
      expiredAt: info.expiredAt,
    }
  },
}
