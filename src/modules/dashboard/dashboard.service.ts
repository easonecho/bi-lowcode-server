/**
 * 仪表板模块 Service
 * P1 修复: 删除时用 $transaction 包裹 (先解除 charts.dashboardId 再删除仪表板)
 * P2-3: 支持 groupId 分组筛选
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import { prismaTransaction } from '../../utils/base-service'
import logger from '../../utils/logger'
import { CreateDashboardInput, UpdateDashboardInput } from './dashboard.dto'
import {
  getTenantId,
  ensureTenantScope,
  getAuditUsername,
  getRequestContext,
} from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { ADMIN_ROLE_CODE } from '../../middleware/role'
import { signUploadUrlsDeep } from '../../utils/upload-url'
import { buildDashboardOrderBy } from '../../utils/dashboard-sort'

/**
 * 对看板输出中的 layout 与图表 config 做上传地址签名
 * - 只影响响应, 不写回数据库
 */
function signDashboardAssets<T>(d: T): T {
  if (!d || typeof d !== 'object') return d
  const target = d as Record<string, unknown>
  target.layout = signUploadUrlsDeep(target.layout)
  const charts = target.charts
  if (Array.isArray(charts)) {
    for (const c of charts) {
      if (c && typeof c === 'object') {
        const chart = c as Record<string, unknown>
        chart.config = signUploadUrlsDeep(chart.config)
      }
    }
  }
  return d
}

const commonInclude = {
  creator: { select: { id: true, username: true, nickname: true } },
  _count: { select: { charts: true } },
}

/**
 * 🔑 列表页字段集合：与 commonInclude 等价，但显式排除 layout（整份画布 JSON）。
 *   看板卡片只需要名称/描述/缩略图等摘要字段，列表响应体不再携带画布数据。
 */
const summarySelect = {
  id: true,
  name: true,
  description: true,
  thumbnail: true,
  status: true,
  isPublic: true,
  groupId: true,
  creatorId: true,
  tenantId: true,
  createBy: true,
  updateBy: true,
  deleted: true,
  createdAt: true,
  updatedAt: true,
  creator: { select: { id: true, username: true, nickname: true } },
  _count: { select: { charts: true } },
}

const detailInclude = {
  ...commonInclude,
  charts: {
    include: { dataset: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
}

export async function list(q: {
  page?: number
  pageSize?: number
  keyword?: string
  status?: number
  isPublic?: boolean
  onlyFavorites?: boolean
  userId?: number
  groupId?: number
  ungrouped?: boolean
  sortBy?: string
}) {
  const { page, pageSize, skip, take } = parsePagination(q)
  const where: any = {}
  if (q.keyword) {
    where.OR = [{ name: { contains: q.keyword } }, { description: { contains: q.keyword } }]
  }
  if (q.status !== undefined) where.status = Number(q.status)
  if (q.isPublic !== undefined)
    where.isPublic = q.isPublic === true || String(q.isPublic) === 'true'
  if (q.onlyFavorites && q.userId) {
    where.favorites = { some: { userId: Number(q.userId) } }
  }
  // P2-3: 分组筛选 (显式转 number, 避免 query 字符串传入 Prisma)
  if (q.ungrouped) {
    where.groupId = null
  } else if (q.groupId !== undefined && q.groupId !== null) {
    const gid = Number(q.groupId)
    if (!Number.isNaN(gid)) where.groupId = gid
  }
  where.deleted = false
  where.tenantId = getTenantId()
  // 可见性: 有 ACL 记录时由授权决定, 否则回落到行级数据范围
  const dataScopeWhere = await buildDataScopeWhere()
  const aclWhere = await buildDashboardAclWhere(dataScopeWhere)
  if (aclWhere) {
    where.AND = [...(Array.isArray(where.AND) ? where.AND : []), aclWhere]
  } else {
    Object.assign(where, dataScopeWhere)
  }

  const result = await paginate(prisma.dashboard as any, {
    where,
    // 🔑 列表只返回摘要字段（不含 layout），避免响应体随画布规模膨胀
    select: q.userId
      ? {
          ...summarySelect,
          favorites: { where: { userId: q.userId }, select: { id: true } },
        }
      : summarySelect,
    orderBy: buildDashboardOrderBy(q.sortBy),
    page,
    pageSize,
    skip,
    take,
  })

  // 🔑 已发布/草稿数量按当前筛选条件全量统计，避免只统计当前页
  const [published, draft] = await Promise.all([
    prisma.dashboard.count({ where: { ...where, status: 1 } }),
    prisma.dashboard.count({ where: { ...where, status: 0 } }),
  ])

  return { ...result, counts: { published, draft } }
}

// ============================================================================
// 看板级访问控制 (ACL)
// ============================================================================
// 语义: 存在 dashboard_acl 记录时, 仅创建者 / 管理员 / 命中的用户或角色可访问;
//       无记录时保持原行为 (租户 + 数据范围), 已有看板不受影响。

/** 当前登录用户是否系统管理员 (权限码含 * 或角色 code = ADMIN) */
async function currentUserIsAdmin(): Promise<boolean> {
  const ctx = getRequestContext()
  if (!ctx) return false
  if (ctx.perms?.includes('*')) return true
  const roleIds = ctx.roleIds?.length ? ctx.roleIds : [ctx.roleId]
  const roles = await prisma.role.findMany({
    where: { id: { in: roleIds }, deleted: false },
    select: { code: true },
  })
  return roles.some((role) => role.code === ADMIN_ROLE_CODE)
}

/**
 * 列表查询用的可见性条件:
 * - 管理员 / 非 HTTP 上下文 -> null (不追加条件)
 * - 普通用户 -> 本人创建 | 命中 ACL 授权 | (无 ACL 记录 且 命中数据范围)
 *
 * 说明: 有 ACL 记录的看板, 可见性完全由 ACL 决定 (显式授权优先于行级数据范围),
 *       否则会出现「授权了却因为 self 范围看不到」的矛盾。
 */
export async function buildDashboardAclWhere(
  dataScopeWhere: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const ctx = getRequestContext()
  if (!ctx) return null
  if (await currentUserIsAdmin()) return null
  const roleIds = ctx.roleIds?.length ? ctx.roleIds : [ctx.roleId]
  return {
    OR: [
      { creatorId: ctx.userId },
      {
        acls: {
          some: {
            OR: [
              { subjectType: 'user', subjectId: ctx.userId },
              { subjectType: 'role', subjectId: { in: roleIds } },
            ],
          },
        },
      },
      { AND: [{ acls: { none: {} } }, dataScopeWhere] },
    ],
  }
}

/**
 * 校验当前用户对指定看板的权限。
 * 返回 true 表示该看板存在 ACL 记录 (此时调用方应跳过行级数据范围校验)。
 * permission='edit' 时要求命中 edit 级授权 (创建者与管理员不受限)。
 */
export async function ensureDashboardAcl(
  dashboard: { id: number; creatorId: number },
  permission: 'view' | 'edit' = 'view',
): Promise<boolean> {
  const acls = await prisma.dashboardAcl.findMany({
    where: { dashboardId: dashboard.id },
    select: { subjectType: true, subjectId: true, permission: true },
  })
  // 没有任何 ACL 记录: 沿用租户 + 数据范围控制
  if (acls.length === 0) return false

  const ctx = getRequestContext()
  // 非 HTTP 链路 (调度任务/脚本) 不做 ACL 校验
  if (!ctx) return true
  // 创建者始终可查看与编辑
  if (ctx.userId === dashboard.creatorId) return true
  if (await currentUserIsAdmin()) return true

  const roleIds = ctx.roleIds?.length ? ctx.roleIds : [ctx.roleId]
  const hit = (acl: { subjectType: string; subjectId: number }) =>
    acl.subjectType === 'user'
      ? acl.subjectId === ctx.userId
      : acl.subjectType === 'role' && roleIds.includes(acl.subjectId)

  if (!acls.some(hit)) {
    throw BizException.forbidden('没有权限访问该看板')
  }
  if (permission === 'edit' && !acls.some((acl) => acl.permission === 'edit' && hit(acl))) {
    throw BizException.forbidden('没有权限修改该看板')
  }
  return true
}

/** 读取看板列表的 ACL 记录 (仅创建者/管理员/edit 授权者可管理) */
export async function listAcl(id: number) {
  const dashboard = await loadDashboard(id, 'edit')
  return prisma.dashboardAcl.findMany({
    where: { dashboardId: dashboard.id },
    orderBy: { id: 'asc' },
  })
}

export interface DashboardAclInput {
  subjectType: 'user' | 'role'
  subjectId: number
  permission: 'view' | 'edit'
}

/** 整体替换看板的 ACL 记录 (先清空再写入, 保证唯一约束与顺序一致) */
export async function replaceAcl(id: number, items: DashboardAclInput[]) {
  const dashboard = await loadDashboard(id, 'edit')
  const rows = items.map((item) => ({
    dashboardId: dashboard.id,
    subjectType: item.subjectType,
    subjectId: item.subjectId,
    permission: item.permission,
    tenantId: getTenantId(),
    createBy: getAuditUsername(),
  }))
  await prismaTransaction(async (tx) => {
    await tx.dashboardAcl.deleteMany({ where: { dashboardId: dashboard.id } })
    if (rows.length > 0) await tx.dashboardAcl.createMany({ data: rows })
  })
  return prisma.dashboardAcl.findMany({
    where: { dashboardId: dashboard.id },
    orderBy: { id: 'asc' },
  })
}

/** 读取看板详情并做租户/数据范围/ACL 校验 (返回未签名数据, 供内部复用) */
async function loadDashboard(id: number, permission: 'view' | 'edit' = 'view') {
  const d = await prisma.dashboard.findUnique({ where: { id }, include: detailInclude })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  if (d.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)
  // 有 ACL 记录时可见性由授权决定 (显式授权优先于行级数据范围)
  const hasAcl = await ensureDashboardAcl(d, permission)
  if (!hasAcl) await ensureDataScope(d)
  return d
}

export async function getById(id: number) {
  return signDashboardAssets(await loadDashboard(id))
}

export async function create(input: CreateDashboardInput, creatorId: number) {
  const d = await prisma.dashboard.create({
    data: { ...input, creatorId, createBy: getAuditUsername(), tenantId: getTenantId() } as any,
  })
  return signDashboardAssets(d)
}

export async function update(id: number, input: UpdateDashboardInput) {
  await loadDashboard(id, 'edit')
  const { version, ...data } = input
  // 🔑 groupId 与 group 关系字段在 Prisma 类型上互斥，沿用原有的 any 断言
  const updateData = { ...data, updateBy: getAuditUsername(), version: { increment: 1 } } as any
  // 🔑 乐观锁：带 version 时用 updateMany 原子校验并自增，避免并发覆盖
  if (version !== undefined) {
    const r = await prisma.dashboard.updateMany({
      where: { id, version, deleted: false },
      data: updateData,
    })
    if (r.count === 0) {
      // 版本不匹配（或记录已被删除）：409 让前端决定覆盖还是刷新
      throw new BizException(ErrorCode.DASHBOARD_VERSION_CONFLICT, undefined, 409)
    }
    return signDashboardAssets(await prisma.dashboard.findUnique({ where: { id } }))
  }
  return signDashboardAssets(await prisma.dashboard.update({ where: { id }, data: updateData }))
}

/**
 * 删除: 事务解除图表关联后再删除 (P1 修复)
 */
export async function remove(id: number) {
  await prismaTransaction(async (tx) => {
    const d = await tx.dashboard.findUnique({ where: { id } })
    if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
    ensureTenantScope(d)
    const hasAcl = await ensureDashboardAcl(d, 'edit')
    if (!hasAcl) await ensureDataScope(d)
    await tx.chart.updateMany({ where: { dashboardId: id }, data: { dashboardId: null } })
    await tx.dashboard.update({ where: { id }, data: { deleted: true } })
  })
  logger.info({ id }, '删除仪表板')
}

/**
 * 复制仪表板 (含布局, 不复制图表关联)
 * - 仅复制 dashboard 本身 (名称追加"_副本"后缀, 状态强制为草稿, isPublic=false)
 * - 不复制 charts 关联 (避免误绑定到原数据集外的不存在图表)
 * - layout 字段深拷贝, 避免共享引用
 */
export async function copy(id: number, creatorId: number) {
  const source = await loadDashboard(id)
  const d = await prisma.dashboard.create({
    data: {
      name: `${source.name}_副本`,
      description: source.description,
      layout: source.layout ? JSON.parse(JSON.stringify(source.layout)) : undefined,
      status: 0,
      isPublic: false,
      creatorId,
      createBy: getAuditUsername(),
      tenantId: getTenantId(),
    } as any,
  })
  return signDashboardAssets(d)
}

/**
 * 收藏/取消收藏 (4.4 新增)
 */
export async function toggleFavorite(dashboardId: number, userId: number) {
  await loadDashboard(dashboardId) // ensures exists + scope
  const existing = await prisma.dashboardFavorite.findUnique({
    where: { userId_dashboardId: { userId, dashboardId } },
  })
  if (existing) {
    await prisma.dashboardFavorite.delete({ where: { id: existing.id } })
    return { isFavorited: false }
  }
  await prisma.dashboardFavorite.create({ data: { userId, dashboardId } })
  return { isFavorited: true }
}

export const dashboardService = {
  list,
  getById,
  create,
  update,
  remove,
  copy,
  toggleFavorite,
  listAcl,
  replaceAcl,
}
