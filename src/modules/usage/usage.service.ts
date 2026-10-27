/**
 * ============================================================================
 * 使用分析 Service
 * ============================================================================
 * - 埋点: 看板被打开 (站内 / 公开分享) 时异步写入 usage_events
 * - 统计: 概览指标 + 每日趋势 + 热门看板 + 活跃用户 + 最近访问
 * - 埋点失败仅记录 warn 日志, 不影响主业务流程
 * ============================================================================
 */
import { prisma } from '../../config/prisma'
import { getRequestContext, getTenantId } from '../../utils/request-context'
import logger from '../../utils/logger'

export interface TrackViewInput {
  dashboardId: number
  dashboardName: string
  /** 站内访问可不传, 默认取请求上下文 */
  tenantId?: number
  userId?: number | null
  username?: string | null
  source?: 'web' | 'share'
}

/** 记录一次看板打开事件 (fire-and-forget, 不阻塞响应) */
export function trackDashboardView(input: TrackViewInput): void {
  const tenantId = input.tenantId ?? getRequestContext()?.tenantId ?? 1
  void prisma.usageEvent
    .create({
      data: {
        tenantId,
        dashboardId: input.dashboardId,
        dashboardName: input.dashboardName,
        userId: input.userId ?? null,
        username: input.username ?? null,
        source: input.source ?? 'web',
      },
    })
    .catch((err) => logger.warn({ err, dashboardId: input.dashboardId }, '记录看板使用事件失败'))
}

/** 本地时区的日期键 (YYYY-MM-DD) */
function dateKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 使用分析概览 */
export async function getUsageOverview(days: number) {
  const tenantId = getTenantId()
  const now = new Date()
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  const since = new Date(todayStart)
  since.setDate(since.getDate() - (days - 1))

  const where = { tenantId, createdAt: { gte: since } }

  const [totalViews, todayViews, viewers, trendRows, topDashboardRows, topUserRows, recent] =
    await Promise.all([
      prisma.usageEvent.count({ where }),
      prisma.usageEvent.count({
        where: { tenantId, createdAt: { gte: todayStart } },
      }),
      prisma.usageEvent.findMany({
        where: { ...where, userId: { not: null } },
        distinct: ['userId'],
        select: { userId: true },
      }),
      prisma.usageEvent.findMany({ where, select: { createdAt: true } }),
      prisma.usageEvent.groupBy({
        by: ['dashboardId', 'dashboardName'],
        where,
        _count: { _all: true },
        orderBy: { _count: { dashboardId: 'desc' } },
        take: 10,
      }),
      prisma.usageEvent.groupBy({
        by: ['userId', 'username'],
        where: { ...where, userId: { not: null } },
        _count: { _all: true },
        orderBy: { _count: { userId: 'desc' } },
        take: 10,
      }),
      prisma.usageEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          dashboardId: true,
          dashboardName: true,
          username: true,
          source: true,
          createdAt: true,
        },
      }),
    ])

  // 每日趋势: 按本地日期分组, 并补齐区间内没有数据的日期
  const countMap = new Map<string, number>()
  for (const row of trendRows) {
    const key = dateKey(row.createdAt)
    countMap.set(key, (countMap.get(key) ?? 0) + 1)
  }
  const trend: Array<{ date: string; count: number }> = []
  for (let i = 0; i < days; i++) {
    const d = new Date(since)
    d.setDate(since.getDate() + i)
    const key = dateKey(d)
    trend.push({ date: key, count: countMap.get(key) ?? 0 })
  }

  // 热门看板: 优先使用看板当前名称 (快照名称仅在已删除时兜底)
  const dashboardIds = topDashboardRows
    .map((r) => r.dashboardId)
    .filter((id): id is number => typeof id === 'number')
  const currentNames = dashboardIds.length
    ? await prisma.dashboard.findMany({
        where: { id: { in: dashboardIds } },
        select: { id: true, name: true },
      })
    : []
  const nameMap = new Map(currentNames.map((d) => [d.id, d.name]))
  const topDashboards = topDashboardRows.map((r) => ({
    dashboardId: r.dashboardId,
    dashboardName:
      (r.dashboardId != null ? nameMap.get(r.dashboardId) : undefined) || r.dashboardName,
    views: r._count._all,
  }))

  const topUsers = topUserRows.map((r) => ({
    userId: r.userId,
    username: r.username || `用户 #${r.userId}`,
    views: r._count._all,
  }))

  // 覆盖看板数单独统计 (热门榜只取前 10, 不能直接复用)
  const coverageRows = await prisma.usageEvent.findMany({
    where: { ...where, dashboardId: { not: null } },
    distinct: ['dashboardId'],
    select: { dashboardId: true },
  })

  return {
    range: { days, since, until: now },
    summary: {
      totalViews,
      todayViews,
      activeUsers: viewers.length,
      coveredDashboards: coverageRows.length,
    },
    trend,
    topDashboards,
    topUsers,
    recent: recent.map((r) => ({
      dashboardName: r.dashboardName,
      username: r.username || '-',
      source: r.source,
      createdAt: r.createdAt,
    })),
  }
}
