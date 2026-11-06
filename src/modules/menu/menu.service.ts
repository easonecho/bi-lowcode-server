/**
 * 菜单模块 Service
 * - CRUD + 树形列表 + 根据角色构建用户可见菜单树 + 权限码列表
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import logger from '../../utils/logger'
import { prismaTransaction } from '../../utils/base-service'
import { CreateMenuInput, UpdateMenuInput } from './menu.dto'
import { getTenantId, ensureTenantScope, getAuditUsername } from '../../utils/request-context'
import { getRoleInfo } from '../../utils/role-cache'
import { ADMIN_ROLE_CODE } from '../../middleware/role'
import { mergePermissionCodes } from '../../utils/permission-code'

export interface MenuTreeNode {
  id: number
  name: string
  parentId: number
  orderNum: number
  path?: string | null
  component?: string | null
  query?: string | null
  isFrame: boolean
  isCache: boolean
  menuType: 'M' | 'C' | 'F'
  visible: boolean
  status: number
  perms?: string | null
  icon: string
  children?: MenuTreeNode[]
}

function toVO(m: any): any {
  return m
}

/** 列表所有菜单 (不分页, 管理端使用) */
export async function list(q: { keyword?: string; status?: number }) {
  const where: any = { deleted: false, tenantId: getTenantId() }
  if (q.keyword) {
    where.OR = [{ name: { contains: q.keyword } }, { perms: { contains: q.keyword } }]
  }
  if (q.status !== undefined && q.status !== null && String(q.status) !== '') {
    where.status = Number(q.status)
  }
  const list = await prisma.menu.findMany({
    where,
    orderBy: [{ orderNum: 'asc' }, { id: 'asc' }],
  })
  return list.map(toVO)
}

/** 是否为管理员角色 (按编码判定, 兼容每个租户内置角色 ID 不同的情况) */
async function hasAdminRole(roleIds: number[]): Promise<boolean> {
  const roles = await Promise.all(roleIds.map((id) => getRoleInfo(id)))
  return roles.some((r) => !r.deleted && r.code === ADMIN_ROLE_CODE)
}

/** 获取当前角色可见的菜单树 (M/C 两级用于侧边栏 + 路由) */
export async function getMenuTreeByRoleIds(roleIds: number[]): Promise<MenuTreeNode[]> {
  if (!roleIds || roleIds.length === 0) return []
  const tenantId = getTenantId()
  const isAdmin = await hasAdminRole(roleIds)

  const rows = await prisma.menu.findMany({
    where: {
      deleted: false,
      tenantId,
      status: 1,
      menuType: { in: ['M', 'C'] }, // 目录+菜单, 按钮不进路由树
      ...(isAdmin ? {} : { roleMenus: { some: { roleId: { in: roleIds } } } }),
    },
    orderBy: [{ orderNum: 'asc' }, { id: 'asc' }],
  })

  return buildTree(rows as any[])
}

/** 获取角色的权限码 (Role.permissions + 菜单 perms 合并) */
export async function getPermsByRoleIds(roleIds: number[]): Promise<string[]> {
  if (!roleIds || roleIds.length === 0) return []
  const tenantId = getTenantId()
  const roles = await Promise.all(roleIds.map((id) => getRoleInfo(id)))
  const isAdmin = roles.some((r) => !r.deleted && r.code === ADMIN_ROLE_CODE)

  // 超管直接返回通配符, 与角色表 permissions: ['*'] 保持一致;
  // 否则新增管理页若漏配菜单权限码, admin 也会被前端路由守卫拦截
  if (isAdmin) return ['*']

  const rows = await prisma.menu.findMany({
    where: {
      deleted: false,
      tenantId,
      status: 1,
      perms: { not: null },
      roleMenus: { some: { roleId: { in: roleIds } } },
    },
    select: { perms: true },
  })

  // 角色权限码 (接口鉴权来源) 与菜单按钮权限 (历史配置) 合并,
  // 避免只配置 Role.permissions 时前端按钮不显示
  const rolePerms = roles.filter((r) => !r.deleted).flatMap((r) => r.permissions)
  return mergePermissionCodes([rolePerms, rows.map((r) => r.perms)])
}

/** 获取角色已分配的菜单ID列表 (用于分配回显+勾选) */
export async function getMenuIdsByRoleId(roleId: number): Promise<number[]> {
  const rows = await prisma.roleMenu.findMany({
    where: { roleId },
    select: { menuId: true },
  })
  return rows.map((r) => r.menuId)
}

/** 分配角色菜单 (先全删后插) */
export async function assignRoleMenus(roleId: number, menuIds: number[]): Promise<void> {
  await ensureBuiltinRoleEditable(roleId)
  await prismaTransaction(async (tx) => {
    await tx.roleMenu.deleteMany({ where: { roleId } })
    if (menuIds && menuIds.length > 0) {
      const data = [...new Set(menuIds)].map((id) => ({ roleId, menuId: id }))
      await tx.roleMenu.createMany({ data, skipDuplicates: true })
    }
  })
  logger.info({ roleId, count: menuIds?.length || 0 }, '分配角色菜单')
}

async function ensureBuiltinRoleEditable(roleId: number) {
  // 仅 ADMIN 角色禁止改菜单权限; 按编码判定, 避免多租户下 ID=1 的误判
  const role = await getRoleInfo(roleId)
  if (!role.deleted && role.code === ADMIN_ROLE_CODE) {
    throw new BizException(ErrorCode.ROLE_CANNOT_MODIFY_BUILTIN)
  }
}

export async function getById(id: number) {
  const m = await prisma.menu.findUnique({ where: { id } })
  if (!m || m.deleted) throw BizException.notFound(ErrorCode.MENU_NOT_FOUND)
  ensureTenantScope(m)
  return toVO(m)
}

export async function create(input: CreateMenuInput) {
  const tenantId = getTenantId()
  if (input.parentId > 0) {
    const p = await prisma.menu.findUnique({ where: { id: input.parentId } })
    if (!p || p.deleted) throw new BizException(ErrorCode.MENU_PARENT_INVALID)
  }
  const r = await prisma.menu.create({
    data: { ...input, tenantId, createBy: getAuditUsername() } as any,
  })
  logger.info({ id: r.id, name: input.name }, '创建菜单')
  return toVO(r)
}

export async function update(id: number, input: UpdateMenuInput) {
  await getById(id)
  if (input.parentId !== undefined && input.parentId > 0) {
    if (input.parentId === id) throw new BizException(ErrorCode.MENU_PARENT_INVALID)
    const p = await prisma.menu.findUnique({ where: { id: input.parentId } })
    if (!p || p.deleted) throw new BizException(ErrorCode.MENU_PARENT_INVALID)
  }
  const r = await prisma.menu.update({
    where: { id },
    data: { ...input, updateBy: getAuditUsername() } as any,
  })
  logger.info({ id }, '更新菜单')
  return toVO(r)
}

export async function remove(id: number) {
  await prismaTransaction(async (tx) => {
    const m = await tx.menu.findUnique({ where: { id } })
    if (!m || m.deleted) throw BizException.notFound(ErrorCode.MENU_NOT_FOUND)
    ensureTenantScope(m)
    const children = await tx.menu.count({
      where: { parentId: id, deleted: false, tenantId: m.tenantId },
    })
    if (children > 0) throw new BizException(ErrorCode.MENU_HAS_CHILDREN)
    // 同时清除 role_menus 关联
    await tx.roleMenu.deleteMany({ where: { menuId: id } })
    await tx.menu.update({ where: { id }, data: { deleted: true } })
  })
  logger.info({ id }, '删除菜单')
}

/** 构建菜单树 (扁平→嵌套 children) */
export function buildTree(list: MenuTreeNode[]): MenuTreeNode[] {
  const map = new Map<number, MenuTreeNode>()
  const roots: MenuTreeNode[] = []
  for (const item of list) {
    map.set(item.id, { ...item, children: [] })
  }
  for (const item of list) {
    const node = map.get(item.id)!
    if (item.parentId === 0 || !map.has(item.parentId)) {
      roots.push(node)
    } else {
      const parent = map.get(item.parentId)!
      parent.children!.push(node)
    }
  }
  return roots
}

/** 管理端下拉选择: 菜单树 (排除自身及子孙, 避免循环) */
export async function getMenuTreeForSelect(excludeId?: number) {
  const tenantId = getTenantId()
  let rows = await prisma.menu.findMany({
    where: { deleted: false, tenantId, status: 1 },
    orderBy: [{ orderNum: 'asc' }, { id: 'asc' }],
    select: { id: true, parentId: true, name: true, menuType: true },
  })
  if (excludeId) {
    const excludeSet = new Set<number>()
    const collect = (pid: number) => {
      excludeSet.add(pid)
      rows.filter((r) => r.parentId === pid).forEach((r) => collect(r.id))
    }
    collect(excludeId)
    rows = rows.filter((r) => !excludeSet.has(r.id))
  }
  return buildTree(rows as any[])
}

export const menuService = {
  list,
  getById,
  create,
  update,
  remove,
  getMenuTreeByRoleIds,
  getPermsByRoleIds,
  getMenuIdsByRoleId,
  assignRoleMenus,
  getMenuTreeForSelect,
  buildTree,
}
