/**
 * ============================================================================
 * 定时报表订阅模块 Service
 * ============================================================================
 * - 订阅 CRUD: 为看板配置 cron + 收件人 + 投递渠道
 * - 定时生成: scheduler 每分钟调用 evaluateDueReportSubscriptions,
 *   以订阅创建者身份运行, 复用 datasetService.execute, 确保租户隔离与
 *   行级/列级权限正常生效
 * - 投递记录: 每次生成一份数据快照落库 (report_deliveries), 站内可查看;
 *   channel=webhook 时额外推送摘要 (5s 超时, 失败不阻断落库)
 * ============================================================================
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import { getTenantId, ensureTenantScope, runWithContext } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { matchCron, isSameMinute } from '../../utils/cron'
import { formatReportTitle, truncateRows } from '../../utils/report-format'
import { datasetService } from '../dataset/dataset.service'
import logger from '../../utils/logger'
import { assertSafeDbHost } from '../../utils/network-guard'
import { recordSchedulerFailure } from '../../utils/metrics'
import type {
  CreateSubscriptionInput,
  UpdateSubscriptionInput,
  ListDeliveriesQuery,
} from './report.dto'

/** 单次报表最多生成多少张图表 (防止超大看板拖垮调度) */
const MAX_CHARTS = 20
/** 每张图表最多保留多少行数据 */
const MAX_ROWS = 50

interface ReportChartSnapshot {
  id: number
  name: string
  type: string
  datasetId: number
  datasetName: string | null
  columns: string[]
  rows: Record<string, unknown>[]
  truncated: boolean
  error?: string
}

interface ReportSnapshot {
  dashboard: {
    id: number
    name: string
    description: string | null
    chartCount: number
  }
  charts: ReportChartSnapshot[]
  generatedAt: string
}

const subscriptionInclude = {
  dashboard: { select: { id: true, name: true } },
  creator: { select: { id: true, username: true, nickname: true } },
  _count: { select: { deliveries: true } },
}

// ============================================================================
// 权限与校验
// ============================================================================

async function ensureDashboardAccess(dashboardId: number) {
  const dashboard = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!dashboard || dashboard.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(dashboard)
  await ensureDataScope(dashboard)
  return dashboard
}

async function getSubscriptionOrThrow(id: number) {
  const subscription = await prisma.reportSubscription.findUnique({
    where: { id },
    include: subscriptionInclude,
  })
  if (!subscription || subscription.deleted) {
    throw BizException.notFound(ErrorCode.REPORT_SUBSCRIPTION_NOT_FOUND)
  }
  ensureTenantScope(subscription)
  await ensureDataScope(subscription)
  return subscription
}

function validateChannel(channel: string, webhookUrl?: string | null) {
  if (channel === 'webhook' && !webhookUrl) {
    throw BizException.paramError('投递渠道为 Webhook 时必须填写回调地址')
  }
}

// ============================================================================
// 订阅 CRUD
// ============================================================================

export async function listSubscriptions(dashboardId: number) {
  await ensureDashboardAccess(dashboardId)
  const where: Record<string, unknown> = {
    dashboardId,
    deleted: false,
    tenantId: getTenantId(),
  }
  Object.assign(where, await buildDataScopeWhere())
  return prisma.reportSubscription.findMany({
    where,
    include: subscriptionInclude,
    orderBy: { createdAt: 'desc' },
  })
}

export async function createSubscription(input: CreateSubscriptionInput, creatorId: number) {
  await ensureDashboardAccess(input.dashboardId)
  validateChannel(input.channel, input.webhookUrl)
  return prisma.reportSubscription.create({
    data: {
      name: input.name,
      dashboardId: input.dashboardId,
      cron: input.cron,
      recipients: input.recipients || null,
      channel: input.channel,
      webhookUrl: input.channel === 'webhook' ? input.webhookUrl || null : null,
      enabled: input.enabled,
      creatorId,
      createBy: 'system',
      tenantId: getTenantId(),
    },
    include: subscriptionInclude,
  })
}

export async function updateSubscription(id: number, input: UpdateSubscriptionInput) {
  const subscription = await getSubscriptionOrThrow(id)
  const channel = input.channel ?? subscription.channel
  const webhookUrl = input.webhookUrl !== undefined ? input.webhookUrl : subscription.webhookUrl
  validateChannel(channel, webhookUrl)
  if (input.dashboardId && input.dashboardId !== subscription.dashboardId) {
    await ensureDashboardAccess(input.dashboardId)
  }

  const data: Record<string, unknown> = { ...input, updateBy: 'system' }
  if ('recipients' in input) data.recipients = input.recipients || null
  // 渠道切回站内时清空 webhook, 避免残留地址
  data.webhookUrl = channel === 'webhook' ? webhookUrl || null : null

  return prisma.reportSubscription.update({
    where: { id },
    data,
    include: subscriptionInclude,
  })
}

export async function removeSubscription(id: number) {
  await getSubscriptionOrThrow(id)
  await prisma.reportSubscription.update({
    where: { id },
    data: { deleted: true, updateBy: 'system' },
  })
  logger.info({ id }, '删除报表订阅')
}

// ============================================================================
// 投递记录
// ============================================================================

export async function listDeliveries(query: ListDeliveriesQuery) {
  const { page, pageSize, skip, take } = parsePagination(query)
  const where: Record<string, unknown> = { tenantId: getTenantId() }
  if (query.subscriptionId) where.subscriptionId = query.subscriptionId
  if (query.dashboardId) where.dashboardId = query.dashboardId
  if (query.unreadOnly) where.readFlag = 0
  return paginate(prisma.reportDelivery as any, {
    where,
    include: { subscription: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'desc' },
    page,
    pageSize,
    skip,
    take,
  })
}

export async function getDelivery(id: number) {
  const delivery = await prisma.reportDelivery.findUnique({ where: { id } })
  if (!delivery) throw BizException.notFound(ErrorCode.REPORT_DELIVERY_NOT_FOUND)
  ensureTenantScope(delivery)
  return delivery
}

export async function markDeliveryRead(id: number) {
  await getDelivery(id)
  return prisma.reportDelivery.update({ where: { id }, data: { readFlag: 1 } })
}

// ============================================================================
// 报表生成与投递
// ============================================================================

/** 以订阅创建者身份构建请求上下文 (租户 / 角色 / 数据范围) */
async function buildSubscriptionContext(subscription: { creatorId: number; tenantId: number }) {
  const user = await prisma.user.findUnique({
    where: { id: subscription.creatorId },
    include: { role: true, userRoles: true },
  })
  const roleIds = user
    ? Array.from(new Set([user.roleId, ...user.userRoles.map((item) => item.roleId)]))
    : []
  return {
    tenantId: subscription.tenantId,
    userId: subscription.creatorId,
    roleId: user?.roleId ?? 2,
    dsType: user?.role?.dsType ?? 'all',
    roleIds,
    username: user?.username ?? undefined,
  }
}

/** 生成看板数据快照 (需在订阅创建者上下文中执行) */
async function buildSnapshot(dashboardId: number): Promise<ReportSnapshot> {
  const dashboard = await prisma.dashboard.findUnique({
    where: { id: dashboardId },
    include: {
      charts: {
        where: { deleted: false },
        orderBy: { createdAt: 'asc' },
        include: { dataset: { select: { id: true, name: true } } },
      },
    },
  })
  if (!dashboard || dashboard.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(dashboard)

  const charts: ReportChartSnapshot[] = []
  for (const chart of dashboard.charts.slice(0, MAX_CHARTS)) {
    const base = {
      id: chart.id,
      name: chart.name,
      type: chart.type,
      datasetId: chart.datasetId,
      datasetName: chart.dataset?.name ?? null,
    }
    try {
      // 多取一行用于判断是否截断
      const result = await datasetService.execute(chart.datasetId, MAX_ROWS + 1)
      const { rows, truncated } = truncateRows(result.rows as Record<string, unknown>[], MAX_ROWS)
      charts.push({ ...base, columns: result.columns, rows, truncated })
    } catch (e) {
      // 单张图表失败不影响整体报表
      charts.push({
        ...base,
        columns: [],
        rows: [],
        truncated: false,
        error: e instanceof Error ? e.message : '数据查询失败',
      })
    }
  }

  return {
    dashboard: {
      id: dashboard.id,
      name: dashboard.name,
      description: dashboard.description,
      chartCount: dashboard.charts.length,
    },
    charts,
    generatedAt: new Date().toISOString(),
  }
}

/** Webhook 推送摘要: 内置 fetch, 5s 超时, 失败仅记录日志返回 false */
async function sendWebhook(url: string, payload: Record<string, unknown>): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    // SSRF 防护：仅允许 http/https，且拒绝内网/回环/保留地址；禁止跟随重定向
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('webhook 仅支持 http/https')
    }
    await assertSafeDbHost(parsed.hostname)

    const fetchFn = (globalThis as unknown as { fetch?: typeof fetch }).fetch
    if (typeof fetchFn !== 'function') return false
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
    })
    return res.ok
  } catch (e) {
    logger.warn({ url, err: e }, '报表 Webhook 推送失败')
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 执行一次报表生成并落库 */
async function executeReport(subscription: any, now: Date) {
  const context = await buildSubscriptionContext(subscription)
  let dashboardName: string = subscription.dashboard?.name ?? `看板#${subscription.dashboardId}`
  let status = 'success'
  let message = ''
  let snapshot: ReportSnapshot | null = null

  try {
    snapshot = await runWithContext(context, async () => {
      const result = await buildSnapshot(subscription.dashboardId)
      dashboardName = result.dashboard.name
      return result
    })
  } catch (e) {
    status = 'failed'
    message = e instanceof Error ? e.message : '报表生成失败'
    logger.error(
      {
        module: 'report',
        action: 'generate',
        subscriptionId: subscription.id,
        reason: message,
        err: e,
      },
      '报表生成失败',
    )
  }

  // Webhook 推送 (仅成功且渠道为 webhook)
  if (snapshot && subscription.channel === 'webhook' && subscription.webhookUrl) {
    const ok = await sendWebhook(subscription.webhookUrl, {
      subscriptionId: subscription.id,
      title: formatReportTitle(dashboardName, now),
      dashboard: snapshot.dashboard,
      charts: snapshot.charts.map((chart) => ({
        id: chart.id,
        name: chart.name,
        type: chart.type,
        datasetName: chart.datasetName,
        rowCount: chart.rows.length,
        truncated: chart.truncated,
        error: chart.error,
      })),
      generatedAt: snapshot.generatedAt,
    })
    message = ok ? '报表已生成并推送至 Webhook' : '报表已生成，但 Webhook 推送失败'
  } else if (snapshot) {
    message = subscription.recipients
      ? `报表已生成，收件人: ${subscription.recipients}`
      : '报表已生成（未设置收件人，可在投递记录中查看）'
  }

  const delivery = await prisma.reportDelivery.create({
    data: {
      subscriptionId: subscription.id,
      dashboardId: subscription.dashboardId,
      dashboardName,
      title: formatReportTitle(dashboardName, now),
      content: (snapshot ?? { error: message }) as any,
      recipients: subscription.recipients ?? '',
      channel: subscription.channel,
      status,
      message: message.slice(0, 500),
      readFlag: 0,
      tenantId: subscription.tenantId,
    },
  })

  await prisma.reportSubscription.update({
    where: { id: subscription.id },
    data: { lastRunAt: now, lastStatus: status, lastMessage: message.slice(0, 500) },
  })

  return delivery
}

/** 手动立即生成一次 (HTTP 请求内) */
export async function runSubscriptionNow(id: number) {
  const subscription = await getSubscriptionOrThrow(id)
  return executeReport(subscription, new Date())
}

/** 定时执行所有到期订阅 (scheduler 调用, 无 HTTP 上下文) */
export async function evaluateDueReportSubscriptions(now: Date = new Date()): Promise<void> {
  const subscriptions = await prisma.reportSubscription.findMany({
    where: { enabled: true, deleted: false },
    include: { dashboard: { select: { id: true, name: true } } },
  })
  for (const subscription of subscriptions) {
    if (!matchCron(subscription.cron, now)) continue
    // 同一分钟内不重复生成 (服务重启 / 多次 tick)
    if (subscription.lastRunAt && isSameMinute(subscription.lastRunAt, now)) continue
    try {
      await executeReport(subscription, now)
    } catch (e) {
      recordSchedulerFailure('report')
      logger.error(
        {
          module: 'report',
          action: 'deliver',
          subscriptionId: subscription.id,
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '定时报表执行失败',
      )
    }
  }
}
