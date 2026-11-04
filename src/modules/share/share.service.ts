/**
 * 看板分享模块 Service
 * - 生成/取消公开分享链接 (含可选密码 + 可选有效期)
 * - 公开访问通过 token + 密码验证
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { ensureTenantScope, runWithContext } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { signUploadUrlsDeep } from '../../utils/upload-url'
import { datasetService } from '../dataset/dataset.service'
import { trackDashboardView } from '../usage/usage.service'
import type { AggregateSpec } from '../../utils/aggregate'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'

const SHARE_TOKEN_BYTES = 24

function generateShareToken(): string {
  return `dash_${crypto.randomBytes(SHARE_TOKEN_BYTES).toString('hex')}`
}

/** 获取看板的分享配置 */
export async function getShareConfig(dashboardId: number) {
  const d = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)
  await ensureDataScope(d)

  return {
    shareToken: d.shareToken,
    shareUrl: d.shareToken ? `/share/${d.shareToken}` : null,
    hasPassword: !!d.sharePassword,
    expiresAt: d.shareExpiresAt,
    isShared: !!d.shareToken,
  }
}

/** 创建/更新分享 (幂等: 每次生成新 token) */
export async function createShare(
  dashboardId: number,
  opts: { password?: string; expiresInHours?: number },
) {
  const d = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)
  await ensureDataScope(d)

  const token = generateShareToken()
  const hashedPassword = opts.password ? await bcrypt.hash(opts.password, 10) : null
  const expiresAt = opts.expiresInHours
    ? new Date(Date.now() + opts.expiresInHours * 3600 * 1000)
    : null

  await prisma.dashboard.update({
    where: { id: dashboardId },
    data: {
      shareToken: token,
      sharePassword: hashedPassword,
      shareExpiresAt: expiresAt,
    },
  })

  return {
    shareToken: token,
    shareUrl: `/share/${token}`,
    hasPassword: !!hashedPassword,
    expiresAt: expiresAt,
    isShared: true,
  }
}

/** 取消分享 */
export async function revokeShare(dashboardId: number) {
  const d = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)
  await ensureDataScope(d)

  await prisma.dashboard.update({
    where: { id: dashboardId },
    data: {
      shareToken: null,
      sharePassword: null,
      shareExpiresAt: null,
    },
  })
}

/**
 * 内部: 按 token 加载分享看板并校验 存在/过期/密码
 * 供「公开看板详情」与「公开数据集取数」复用
 */
async function loadSharedDashboard(token: string, password?: string) {
  const d = await prisma.dashboard.findFirst({
    where: { shareToken: token, deleted: false },
  })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_SHARE_NOT_FOUND)

  // 过期校验
  if (d.shareExpiresAt && d.shareExpiresAt < new Date()) {
    throw new BizException(ErrorCode.DASHBOARD_SHARE_EXPIRED, '分享链接已过期')
  }

  // 密码校验
  if (d.sharePassword) {
    if (!password) {
      throw new BizException(ErrorCode.DASHBOARD_SHARE_PASSWORD_REQUIRED, '请输入访问密码')
    }
    if (!(await bcrypt.compare(password, d.sharePassword))) {
      throw new BizException(ErrorCode.DASHBOARD_SHARE_PASSWORD_INVALID, '访问密码错误')
    }
  }
  return d
}

/** 从看板 layout 中解析实际绑定的数据集 ID 集合 (公开取数白名单) */
function collectLayoutDatasetIds(layout: unknown): Set<number> {
  const ids = new Set<number>()
  const components = (layout as { components?: unknown })?.components
  if (!Array.isArray(components)) return ids
  for (const c of components) {
    const id = (c as { dataSource?: { datasetId?: unknown } })?.dataSource?.datasetId
    if (typeof id === 'number' && Number.isFinite(id)) ids.add(id)
  }
  return ids
}

/**
 * 公开访问看板 (通过 share token + 可选密码)
 */
export async function getPublicDashboard(token: string, password?: string) {
  const shared = await loadSharedDashboard(token, password)
  const d = await prisma.dashboard.findUnique({
    where: { id: shared.id },
    include: {
      charts: {
        where: { deleted: false },
        include: { dataset: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'asc' as const },
      },
    },
  })
  if (!d) throw BizException.notFound(ErrorCode.DASHBOARD_SHARE_NOT_FOUND)

  // 使用分析埋点: 公开分享访问计入看板打开 (匿名, 无用户)
  trackDashboardView({
    dashboardId: d.id,
    dashboardName: d.name,
    tenantId: d.tenantId,
    source: 'share',
  })

  return {
    id: d.id,
    name: d.name,
    description: d.description,
    layout: signUploadUrlsDeep(d.layout),
    isPasswordProtected: !!d.sharePassword,
    charts: d.charts.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      config: signUploadUrlsDeep(c.config),
      position: c.position,
      datasetId: c.datasetId,
    })),
  }
}

/**
 * 以看板创建者身份构建取数上下文。
 * 匿名分享页没有登录态，但 RLS 必须按创建者的角色/本人规则过滤，
 * 否则只能命中「全员」规则，会把角色/本人限定的数据暴露给匿名访问者。
 */
async function buildShareContext(d: { creatorId: number; tenantId: number }) {
  const user = await prisma.user.findUnique({
    where: { id: d.creatorId },
    include: { role: true, userRoles: true },
  })
  return {
    tenantId: d.tenantId,
    userId: d.creatorId,
    roleId: user?.roleId ?? 2,
    dsType: user?.role?.dsType ?? 'all',
    roleIds: user ? Array.from(new Set([user.roleId, ...user.userRoles.map((r) => r.roleId)])) : [],
    username: user?.username ?? 'public-share',
  }
}

/**
 * 公开数据集取数 (匿名访问, 供分享页/嵌入页图表使用)
 * 安全约束:
 *   - 仅允许该看板 layout 中实际绑定的数据集, 防止枚举拖库
 *   - 以看板创建者身份执行 RLS/数据范围，避免匿名用户绕过行级权限
 */
export async function executePublicDataset(
  token: string,
  datasetId: number,
  opts: { password?: string; limit?: number } = {},
) {
  const d = await loadSharedDashboard(token, opts.password)
  if (!collectLayoutDatasetIds(d.layout).has(datasetId)) {
    throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  }

  const limit = Math.min(Math.max(opts.limit ?? 5000, 1), 10000)
  const context = await buildShareContext(d)
  return runWithContext(context, () => datasetService.execute(datasetId, limit))
}

/**
 * 公开数据集服务端分页 (匿名访问)
 * 与 executePublicDataset 共用「layout 白名单 + 创建者 RLS」约束。
 */
export async function pagePublicDataset(
  token: string,
  datasetId: number,
  opts: {
    password?: string
    offset?: number
    limit?: number
    params?: Record<string, any>
    sortBy?: string
    sortOrder?: 'asc' | 'desc'
    filters?: any[]
    withTotal?: boolean
  } = {},
) {
  const d = await loadSharedDashboard(token, opts.password)
  if (!collectLayoutDatasetIds(d.layout).has(datasetId)) {
    throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  }

  const context = await buildShareContext(d)
  return runWithContext(context, () =>
    datasetService.fetchPage(datasetId, {
      offset: opts.offset,
      limit: opts.limit,
      params: opts.params,
      sortBy: opts.sortBy,
      sortOrder: opts.sortOrder,
      filters: opts.filters,
      withTotal: opts.withTotal,
    }),
  )
}

/**
 * 公开数据集筛选候选值 (匿名访问)
 * 与 executePublicDataset 共用「layout 白名单 + 创建者 RLS/列权限」约束。
 */
export async function distinctPublicDataset(
  token: string,
  datasetId: number,
  opts: {
    password?: string
    field: string
    limit?: number
    search?: string
    params?: Record<string, any>
  },
) {
  const d = await loadSharedDashboard(token, opts.password)
  if (!collectLayoutDatasetIds(d.layout).has(datasetId)) {
    throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  }

  const context = await buildShareContext(d)
  return runWithContext(context, () =>
    datasetService.distinctValues(datasetId, {
      field: opts.field,
      limit: opts.limit,
      search: opts.search,
      params: opts.params,
    }),
  )
}

/**
 * 公开数据集聚合查询 (分享页/嵌入页图表使用, 与 executePublicDataset 同一套安全约束)
 */
export async function queryPublicDataset(
  token: string,
  datasetId: number,
  opts: { password?: string; spec: AggregateSpec },
) {
  const d = await loadSharedDashboard(token, opts.password)
  if (!collectLayoutDatasetIds(d.layout).has(datasetId)) {
    throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  }

  const context = await buildShareContext(d)
  return runWithContext(context, () => datasetService.query(datasetId, opts.spec))
}

export const shareService = {
  getShareConfig,
  createShare,
  revokeShare,
  getPublicDashboard,
  executePublicDataset,
  pagePublicDataset,
  distinctPublicDataset,
  queryPublicDataset,
}
