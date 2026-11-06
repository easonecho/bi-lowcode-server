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
import {
  getTenantId,
  ensureTenantScope,
  runWithContext,
  getAuditUsername,
} from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { matchCron, isSameMinute } from '../../utils/cron'
import { formatReportTitle, truncateRows } from '../../utils/report-format'
import { datasetService } from '../dataset/dataset.service'
import logger from '../../utils/logger'
import { assertSafeWebhookUrl, sendSignedWebhook } from '../../utils/webhook'
import {
  assertRobotUrl,
  parseEmailRecipients,
  sendDingtalkReport,
  sendEmailReport,
  sendWecomReport,
  withDeliveryRetry,
  type ReportSummary,
} from '../../utils/report-delivery'
import { buildReportPdf, buildReportPdfFilename } from '../../utils/report-pdf'
import { recordSchedulerFailure } from '../../utils/metrics'
import type { AggregateMetric, AggregateSpec } from '../../utils/aggregate'
import type {
  CreateSubscriptionInput,
  UpdateSubscriptionInput,
  ListDeliveriesQuery,
} from './report.dto'

/** 单次报表最多生成多少张图表 (防止超大看板拖垮调度) */
const MAX_CHARTS = 20
/** 每张图表最多保留多少行数据 */
const MAX_ROWS = 50

function envInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(process.env[name] || '', 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** 投递失败重试次数与指数退避基数 */
const DELIVERY_ATTEMPTS = envInt('REPORT_DELIVERY_ATTEMPTS', 3, 1, 5)
const DELIVERY_RETRY_DELAY_MS = envInt('REPORT_DELIVERY_RETRY_DELAY_MS', 1000, 0, 10000)

function withRetryHint(message: string, attempts: number): string {
  return attempts > 1 ? `${message}（重试 ${attempts - 1} 次）` : message
}

interface ReportChartSnapshot {
  id: number
  name: string
  type: string
  datasetId: number
  datasetName: string | null
  columns: string[]
  rows: Record<string, unknown>[]
  truncated: boolean
  /** 快照是否为聚合结果: true 表示与看板按同一聚合规格取数, false 为原始行 */
  aggregated?: boolean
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

/** 执行投递所需的订阅字段（避免 any，兼容定时任务与手动触发的两种查询结果） */
interface ReportSubscriptionForDelivery {
  id: number
  dashboardId: number
  creatorId: number
  tenantId: number
  channel: string
  recipients: string | null
  webhookUrl: string | null
  webhookSecret: string | null
  dashboard?: { id: number; name: string } | null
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

const ROBOT_CHANNELS = new Set(['webhook', 'wecom', 'dingtalk'])

async function validateChannel(
  channel: string,
  webhookUrl?: string | null,
  recipients?: string | null,
) {
  if (ROBOT_CHANNELS.has(channel) && !webhookUrl) {
    const label =
      channel === 'wecom' ? '企业微信机器人' : channel === 'dingtalk' ? '钉钉机器人' : 'Webhook'
    throw BizException.paramError(`投递渠道为${label}时必须填写机器人/回调地址`)
  }
  if (ROBOT_CHANNELS.has(channel) && webhookUrl) {
    // 保存时即校验地址: 协议/域名白名单/SSRF (含 DNS), 避免定时任务运行时才失败
    try {
      if (channel === 'webhook') {
        await assertSafeWebhookUrl(webhookUrl)
      } else {
        await assertRobotUrl(webhookUrl, channel as 'wecom' | 'dingtalk')
      }
    } catch (e) {
      throw BizException.paramError(
        `回调地址校验失败: ${e instanceof Error ? e.message : '无法访问该地址'}`,
      )
    }
  }
  if (channel === 'email') {
    const { valid, invalid } = parseEmailRecipients(recipients)
    if (valid.length === 0) {
      throw BizException.paramError('投递渠道为邮件时必须填写至少一个有效收件邮箱')
    }
    if (invalid.length > 0) {
      throw BizException.paramError(`收件邮箱格式不正确: ${invalid.slice(0, 3).join(', ')}`)
    }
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
  await validateChannel(input.channel, input.webhookUrl, input.recipients)
  return prisma.reportSubscription.create({
    data: {
      name: input.name,
      dashboardId: input.dashboardId,
      cron: input.cron,
      recipients: input.recipients || null,
      channel: input.channel,
      webhookUrl: ROBOT_CHANNELS.has(input.channel) ? input.webhookUrl || null : null,
      webhookSecret: input.channel === 'dingtalk' ? input.webhookSecret || null : null,
      enabled: input.enabled,
      creatorId,
      createBy: getAuditUsername(),
      tenantId: getTenantId(),
    },
    include: subscriptionInclude,
  })
}

export async function updateSubscription(id: number, input: UpdateSubscriptionInput) {
  const subscription = await getSubscriptionOrThrow(id)
  const channel = input.channel ?? subscription.channel
  const webhookUrl = input.webhookUrl !== undefined ? input.webhookUrl : subscription.webhookUrl
  const webhookSecret =
    input.webhookSecret !== undefined ? input.webhookSecret : subscription.webhookSecret
  const recipients = input.recipients !== undefined ? input.recipients : subscription.recipients
  await validateChannel(channel, webhookUrl, recipients)
  if (input.dashboardId && input.dashboardId !== subscription.dashboardId) {
    await ensureDashboardAccess(input.dashboardId)
  }

  const data: Record<string, unknown> = { ...input, updateBy: getAuditUsername() }
  if ('recipients' in input) data.recipients = input.recipients || null
  // 渠道切换时清理不再使用的地址/密钥，避免残留
  data.webhookUrl = ROBOT_CHANNELS.has(channel) ? webhookUrl || null : null
  data.webhookSecret = channel === 'dingtalk' ? webhookSecret || null : null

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
    data: { deleted: true, updateBy: getAuditUsername() },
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

/** Dashboard.layout 中与报表取数相关的组件字段 (结构定义见前端 views/bi-editor/types) */
export interface LayoutChartComponent {
  type?: string
  name?: string
  datasetId: number
  /** 保存看板时固化的聚合规格 (未启用聚合的组件不存在该字段) */
  aggregateSpec?: unknown
}

/** 聚合方式白名单 (与 dataset.dto 的 aggregateFnSchema 保持一致) */
const AGGREGATE_FNS = new Set(['sum', 'avg', 'count', 'countDistinct', 'max', 'min'])
/** 聚合查询约束 (与 datasetQueryBodySchema 保持一致, 防止客户端固化非法规格) */
const MAX_GROUP_BY = 10
const MAX_METRICS = 20
const MAX_FIELD_LENGTH = 100
const MAX_AGGREGATE_LIMIT = 10000

function safeField(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && trimmed.length <= MAX_FIELD_LENGTH ? trimmed : null
}

/**
 * 校验 layout 中固化的聚合规格。
 * 只保留取数必需的字段, 丢弃 filters/params 等运行时状态,
 * 避免历史看板里的交互条件影响定时报表。
 */
export function normalizeLayoutAggregateSpec(raw: unknown): AggregateSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const input = raw as {
    groupBy?: unknown
    metrics?: unknown
    orderBy?: unknown
    limit?: unknown
  }

  if (input.groupBy !== undefined && !Array.isArray(input.groupBy)) return null
  const groupBy = (Array.isArray(input.groupBy) ? input.groupBy : []).map(safeField)
  if (groupBy.some((item) => item === null) || groupBy.length > MAX_GROUP_BY) return null

  if (!Array.isArray(input.metrics) || input.metrics.length === 0) return null
  if (input.metrics.length > MAX_METRICS) return null
  const metrics: AggregateMetric[] = []
  for (const item of input.metrics) {
    if (!item || typeof item !== 'object') return null
    const metric = item as { field?: unknown; aggregate?: unknown; alias?: unknown }
    const aggregate = typeof metric.aggregate === 'string' ? metric.aggregate : ''
    if (!AGGREGATE_FNS.has(aggregate)) return null
    const field = metric.field === undefined ? undefined : safeField(metric.field)
    if (metric.field !== undefined && !field) return null
    // sum/avg/max/min 必须有度量字段 (与 buildAggregateExpression 的约束一致)
    if (aggregate !== 'count' && aggregate !== 'countDistinct' && !field) return null
    const alias = metric.alias === undefined ? undefined : safeField(metric.alias)
    if (metric.alias !== undefined && !alias) return null
    metrics.push({
      field: field ?? undefined,
      aggregate: aggregate as AggregateMetric['aggregate'],
      alias: alias ?? undefined,
    })
  }

  let orderBy: AggregateSpec['orderBy']
  if (input.orderBy !== undefined) {
    if (!input.orderBy || typeof input.orderBy !== 'object') return null
    const ob = input.orderBy as { field?: unknown; direction?: unknown }
    const field = safeField(ob.field)
    if (!field) return null
    if (ob.direction !== undefined && ob.direction !== 'asc' && ob.direction !== 'desc') {
      return null
    }
    orderBy = ob.direction ? { field, direction: ob.direction } : { field }
  }

  let limit: number | undefined
  if (input.limit !== undefined) {
    const n = Number(input.limit)
    if (!Number.isInteger(n) || n < 1 || n > MAX_AGGREGATE_LIMIT) return null
    limit = n
  }

  return { groupBy: groupBy as string[], metrics, orderBy, limit }
}

/**
 * 从 Dashboard.layout 解析「可见且已绑定数据集」的组件。
 * 编辑器保存看板时写入的是 layout, 旧「图表管理」才写 Chart 表, 两者不能混用。
 * 导出仅为单测覆盖此纯函数, 业务调用请走 resolveChartSources。
 */
export function parseLayoutComponents(layout: unknown): LayoutChartComponent[] {
  if (!layout || typeof layout !== 'object') return []
  const components = (layout as { components?: unknown }).components
  if (!Array.isArray(components)) return []

  const result: LayoutChartComponent[] = []
  for (const item of components) {
    if (!item || typeof item !== 'object') continue
    const comp = item as {
      type?: unknown
      name?: unknown
      visible?: unknown
      dataSource?: { datasetId?: unknown }
      aggregateSpec?: unknown
    }
    // 隐藏组件不进入报表; 未绑定数据集的文本/装饰组件也没有可投递数据
    if (comp.visible === false) continue
    const datasetId = comp.dataSource?.datasetId
    if (typeof datasetId !== 'number' || datasetId <= 0) continue
    const parsed: LayoutChartComponent = {
      type: typeof comp.type === 'string' ? comp.type : undefined,
      name: typeof comp.name === 'string' ? comp.name : undefined,
      datasetId,
    }
    if (comp.aggregateSpec !== undefined) parsed.aggregateSpec = comp.aggregateSpec
    result.push(parsed)
  }
  return result
}

/** 报表图表来源 (统一 layout 组件与旧 Chart 表两种来源) */
interface SnapshotChartSource {
  id: number
  name: string
  type: string
  datasetId: number
  /** 聚合规格; null 表示按原始行取数 */
  aggregateSpec: AggregateSpec | null
}

/** 优先按 layout 组件生成图表来源, 没有绑数据集组件时回退旧 Chart 表 */
async function resolveChartSources(
  layout: unknown,
  dashboardId: number,
): Promise<SnapshotChartSource[]> {
  const components = parseLayoutComponents(layout)
  if (components.length > 0) {
    return components.map((comp, index) => ({
      id: index + 1,
      name: comp.name || `图表 ${index + 1}`,
      type: comp.type || 'unknown',
      datasetId: comp.datasetId,
      aggregateSpec: normalizeLayoutAggregateSpec(comp.aggregateSpec),
    }))
  }

  const charts = await prisma.chart.findMany({
    where: { dashboardId, deleted: false },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, type: true, datasetId: true },
  })
  return charts.map((chart) => ({
    id: chart.id,
    name: chart.name,
    type: chart.type,
    datasetId: chart.datasetId,
    aggregateSpec: null,
  }))
}

/** 批量查询数据集名称, 避免逐图查询 */
async function loadDatasetNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map()
  const rows = await prisma.dataset.findMany({
    where: { id: { in: ids }, deleted: false },
    select: { id: true, name: true },
  })
  return new Map(rows.map((row) => [row.id, row.name]))
}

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
  const dashboard = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!dashboard || dashboard.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(dashboard)

  const picked = (await resolveChartSources(dashboard.layout, dashboardId)).slice(0, MAX_CHARTS)
  const datasetNames = await loadDatasetNames(picked.map((source) => source.datasetId))

  const charts: ReportChartSnapshot[] = []
  for (const source of picked) {
    const base = {
      id: source.id,
      name: source.name,
      type: source.type,
      datasetId: source.datasetId,
      datasetName: datasetNames.get(source.datasetId) ?? null,
    }
    try {
      // 多取一行用于判断是否截断
      // 有固化聚合规格时与看板走同一套 GROUP BY, 保证数字一致; 否则回退原始行
      const spec = source.aggregateSpec
      const result = spec
        ? await datasetService.query(source.datasetId, {
            ...spec,
            limit: Math.min(spec.limit ?? MAX_ROWS + 1, MAX_ROWS + 1),
          })
        : await datasetService.execute(source.datasetId, MAX_ROWS + 1)
      const { rows, truncated } = truncateRows(result.rows as Record<string, unknown>[], MAX_ROWS)
      charts.push({ ...base, columns: result.columns, rows, truncated, aggregated: !!spec })
    } catch (e) {
      // 单张图表失败不影响整体报表
      charts.push({
        ...base,
        columns: [],
        rows: [],
        truncated: false,
        aggregated: false,
        error: e instanceof Error ? e.message : '数据查询失败',
      })
    }
  }

  return {
    dashboard: {
      id: dashboard.id,
      name: dashboard.name,
      description: dashboard.description,
      chartCount: charts.length,
    },
    charts,
    generatedAt: new Date().toISOString(),
  }
}

/** 按订阅渠道投递报表，返回投递结果 */
async function deliverReport(
  subscription: ReportSubscriptionForDelivery,
  snapshot: ReportSnapshot,
  now: Date,
  dashboardName: string,
): Promise<{ ok: boolean; message: string }> {
  const title = formatReportTitle(dashboardName, now)
  const charts = snapshot.charts.map((chart) => ({
    id: chart.id,
    name: chart.name,
    type: chart.type,
    datasetName: chart.datasetName,
    rowCount: chart.rows.length,
    truncated: chart.truncated,
    error: chart.error,
  }))

  const retryOptions = { attempts: DELIVERY_ATTEMPTS, delayMs: DELIVERY_RETRY_DELAY_MS }

  if (subscription.channel === 'webhook' && subscription.webhookUrl) {
    const result = await withDeliveryRetry(async () => {
      const ok = await sendSignedWebhook(subscription.webhookUrl as string, {
        subscriptionId: subscription.id,
        title,
        dashboard: snapshot.dashboard,
        charts,
        generatedAt: snapshot.generatedAt,
      })
      return {
        ok,
        retryable: true,
        message: ok ? '已推送至 Webhook' : 'Webhook 推送失败',
      }
    }, retryOptions)
    return {
      ok: result.ok,
      message: `报表已生成；${withRetryHint(result.message, result.attempts)}`,
    }
  }

  const summary: ReportSummary = {
    title,
    dashboardName,
    chartCount: snapshot.dashboard.chartCount,
    generatedAt: snapshot.generatedAt,
    charts,
  }

  if (subscription.channel === 'email') {
    let attachments: { filename: string; content: Buffer }[] | undefined
    let pdfNote = ''
    try {
      const pdf = await buildReportPdf({
        title,
        dashboardName,
        generatedAt: snapshot.generatedAt,
        chartCount: snapshot.dashboard.chartCount,
        charts: snapshot.charts.map((chart) => ({
          name: chart.name,
          datasetName: chart.datasetName,
          columns: chart.columns,
          rows: chart.rows,
          truncated: chart.truncated,
          error: chart.error,
        })),
      })
      if (pdf) {
        attachments = [{ filename: buildReportPdfFilename(dashboardName, now), content: pdf }]
      } else {
        pdfNote = '；未找到中文字体，PDF 附件已跳过'
      }
    } catch (e) {
      pdfNote = '；PDF 附件生成失败'
      logger.warn(
        {
          module: 'report',
          action: 'pdf',
          subscriptionId: subscription.id,
          reason: e instanceof Error ? e.message : String(e),
        },
        '报表 PDF 附件生成失败',
      )
    }

    const result = await withDeliveryRetry(
      () => sendEmailReport({ recipients: subscription.recipients, summary, attachments }),
      retryOptions,
    )
    return {
      ok: result.ok,
      message: `报表已生成；${withRetryHint(result.message, result.attempts)}${
        result.ok ? pdfNote : ''
      }`,
    }
  }

  if (subscription.channel === 'wecom') {
    if (!subscription.webhookUrl) {
      return { ok: false, message: '报表已生成，但未配置企业微信机器人地址' }
    }
    const result = await withDeliveryRetry(
      () => sendWecomReport(subscription.webhookUrl as string, summary),
      retryOptions,
    )
    return {
      ok: result.ok,
      message: `报表已生成；${withRetryHint(result.message, result.attempts)}`,
    }
  }

  if (subscription.channel === 'dingtalk') {
    if (!subscription.webhookUrl) {
      return { ok: false, message: '报表已生成，但未配置钉钉机器人地址' }
    }
    const result = await withDeliveryRetry(
      () =>
        sendDingtalkReport(subscription.webhookUrl as string, subscription.webhookSecret, summary),
      retryOptions,
    )
    return {
      ok: result.ok,
      message: `报表已生成；${withRetryHint(result.message, result.attempts)}`,
    }
  }

  return {
    ok: true,
    message: subscription.recipients
      ? `报表已生成，收件人: ${subscription.recipients}`
      : '报表已生成（未设置收件人，可在投递记录中查看）',
  }
}

/** 执行一次报表生成并落库 */
async function executeReport(subscription: ReportSubscriptionForDelivery, now: Date) {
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

  // 按渠道投递（生成失败时只落库失败记录，不推送残缺报表）
  if (snapshot) {
    const delivery = await deliverReport(subscription, snapshot, now, dashboardName)
    message = delivery.message
    if (!delivery.ok) status = 'failed'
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
