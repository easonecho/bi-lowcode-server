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
import { getTenantId, ensureTenantScope, getAuditUsername } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { signUploadUrlsDeep } from '../../utils/upload-url'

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
  Object.assign(where, await buildDataScopeWhere())

  return paginate(prisma.dashboard as any, {
    where,
    // 🔑 列表只返回摘要字段（不含 layout），避免响应体随画布规模膨胀
    select: q.userId
      ? {
          ...summarySelect,
          favorites: { where: { userId: q.userId }, select: { id: true } },
        }
      : summarySelect,
    orderBy: { createdAt: 'desc' },
    page,
    pageSize,
    skip,
    take,
  })
}

/** 读取看板详情并做租户/数据范围校验 (返回未签名数据, 供内部复用) */
async function loadDashboard(id: number) {
  const d = await prisma.dashboard.findUnique({ where: { id }, include: detailInclude })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  if (d.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)
  await ensureDataScope(d)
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
  await loadDashboard(id)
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
    await ensureDataScope(d)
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
}
