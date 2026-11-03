/**
 * ============================================================================
 * 告警订阅模块 Service (P1)
 * ============================================================================
 * - 规则 CRUD: 按数据集配置聚合指标 + 阈值 + cron
 * - 定时评估: scheduler 每分钟调用 evaluateDueAlertRules
 * - 事件记录: 触发后写 alert_events, 可选 webhook 回调
 * - 评估取数复用 datasetService.execute, 并以规则创建者身份运行,
 *   确保租户隔离与行级权限 (RLS) 正常生效。
 * ============================================================================
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import { getTenantId, ensureTenantScope, runWithContext } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import { matchCron, isSameMinute } from '../../utils/cron'
import { compareValue } from '../../utils/alert-metrics'
import { type AggregateFn } from '../../utils/aggregate'
import { datasetService } from '../dataset/dataset.service'
import logger from '../../utils/logger'
import { assertSafeDbHost } from '../../utils/network-guard'
import { recordSchedulerFailure } from '../../utils/metrics'
import type { CreateAlertRuleInput, UpdateAlertRuleInput, ListAlertEventsQuery } from './alert.dto'

const AGGREGATE_LABELS: Record<string, string> = {
  count: '行数',
  sum: '求和',
  avg: '平均值',
  max: '最大值',
  min: '最小值',
}

const OPERATOR_LABELS: Record<string, string> = {
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  eq: '=',
  ne: '!=',
}

// ============================================================================
// 权限校验
// ============================================================================

function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

function validateRuleConfig(rule: { aggregate: string; field?: string | null; cron?: string }) {
  if (rule.aggregate !== 'count' && !rule.field) {
    throw BizException.paramError('非 count 聚合必须选择字段')
  }
  if (rule.cron && rule.cron.trim().split(/\s+/).length !== 5) {
    throw BizException.paramError('cron 表达式应为 5 段')
  }
}

// ============================================================================
// 权限校验
// ============================================================================

async function ensureDatasetAccess(datasetId: number) {
  const ds = await prisma.dataset.findUnique({ where: { id: datasetId } })
  if (!ds || ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)
  return ds
}

async function getRuleOrThrow(id: number) {
  const rule = await prisma.alertRule.findUnique({ where: { id } })
  if (!rule || rule.deleted) throw BizException.notFound(ErrorCode.ALERT_RULE_NOT_FOUND)
  ensureTenantScope(rule)
  await ensureDataScope(rule)
  return rule
}

// ============================================================================
// 规则 CRUD
// ============================================================================

export async function listRules(datasetId: number) {
  await ensureDatasetAccess(datasetId)
  const where: Record<string, unknown> = {
    datasetId,
    deleted: false,
    tenantId: getTenantId(),
  }
  Object.assign(where, await buildDataScopeWhere())
  return prisma.alertRule.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: { _count: { select: { events: true } } },
  })
}

export async function createRule(input: CreateAlertRuleInput, creatorId: number) {
  await ensureDatasetAccess(input.datasetId)
  validateRuleConfig(input)
  return prisma.alertRule.create({
    data: {
      name: input.name,
      datasetId: input.datasetId,
      field: input.field || null,
      aggregate: input.aggregate,
      operator: input.operator,
      threshold: input.threshold,
      cron: input.cron,
      enabled: input.enabled,
      webhookUrl: input.webhookUrl || null,
      creatorId,
      createBy: 'system',
      tenantId: getTenantId(),
    },
  })
}

export async function updateRule(id: number, input: UpdateAlertRuleInput) {
  const rule = await getRuleOrThrow(id)
  validateRuleConfig({
    aggregate: input.aggregate ?? rule.aggregate,
    field: input.field !== undefined ? input.field : rule.field,
    cron: input.cron ?? rule.cron,
  })
  if (input.datasetId && input.datasetId !== rule.datasetId) {
    await ensureDatasetAccess(input.datasetId)
  }

  const data: Record<string, unknown> = { ...input, updateBy: 'system' }
  if ('field' in input) data.field = input.field || null
  if ('webhookUrl' in input) data.webhookUrl = input.webhookUrl || null

  return prisma.alertRule.update({ where: { id }, data })
}

export async function removeRule(id: number) {
  await getRuleOrThrow(id)
  await prisma.alertRule.update({
    where: { id },
    data: { deleted: true, updateBy: 'system' },
  })
  logger.info({ id }, '删除告警规则')
}

// ============================================================================
// 告警事件
// ============================================================================

export async function listEvents(query: ListAlertEventsQuery) {
  const { page, pageSize, skip, take } = parsePagination(query)
  const where: Record<string, unknown> = { tenantId: getTenantId() }
  if (query.ruleId) where.ruleId = query.ruleId
  if (query.datasetId) where.datasetId = query.datasetId
  if (query.status !== undefined) where.status = query.status
  return paginate(prisma.alertEvent as any, {
    where,
    orderBy: { createdAt: 'desc' },
    page,
    pageSize,
    skip,
    take,
  })
}

export async function markEventRead(id: number) {
  const event = await prisma.alertEvent.findUnique({ where: { id } })
  if (!event) throw BizException.notFound(ErrorCode.NOT_FOUND)
  ensureTenantScope(event)
  return prisma.alertEvent.update({ where: { id }, data: { status: 1 } })
}

export async function markAllEventsRead(datasetId?: number) {
  const where: Record<string, unknown> = { tenantId: getTenantId(), status: 0 }
  if (datasetId) where.datasetId = datasetId
  return prisma.alertEvent.updateMany({ where, data: { status: 1 } })
}

// ============================================================================
// 规则评估
// ============================================================================

/** 以规则创建者身份构建请求上下文（租户 / 角色 / 数据范围） */
async function buildRuleContext(rule: { creatorId: number; tenantId: number }) {
  const user = await prisma.user.findUnique({
    where: { id: rule.creatorId },
    include: { role: true, userRoles: true },
  })
  const roleIds = user
    ? Array.from(new Set([user.roleId, ...user.userRoles.map((item) => item.roleId)]))
    : []
  return {
    tenantId: rule.tenantId,
    userId: rule.creatorId,
    roleId: user?.roleId ?? 2,
    dsType: user?.role?.dsType ?? 'all',
    roleIds,
    username: user?.username ?? undefined,
  }
}

/** 执行单条规则的评估 */
async function executeRuleEvaluation(rule: any, now: Date) {
  const context = await buildRuleContext(rule)
  // 🔑 聚合下推: SQL 数据集直接在数据源侧执行 GROUP BY，不再拉 5000 行到内存
  //   计算；抽取/文件数据集仍由 datasetService.query 内存聚合兜底。
  const result = await runWithContext(context, () =>
    datasetService.query(rule.datasetId, {
      groupBy: [],
      metrics: [
        {
          aggregate: rule.aggregate as AggregateFn,
          field: rule.field || undefined,
          alias: 'value',
        },
      ],
      limit: 1,
    }),
  )
  const row = result.rows[0] as Record<string, unknown> | undefined
  const rawValue = row?.value
  const numValue = rawValue === null || rawValue === undefined ? NaN : Number(rawValue)
  // 与内存聚合语义保持一致: 无有效数值时按 0 处理（告警阈值均为数值型）
  const value = Number.isFinite(numValue) ? numValue : 0
  const triggered = compareValue(value, rule.operator, rule.threshold)

  let eventId: number | null = null
  if (triggered) {
    const message =
      `告警【${rule.name}】触发：${AGGREGATE_LABELS[rule.aggregate] ?? rule.aggregate}` +
      `${rule.field ? `(${rule.field})` : ''} = ${formatValue(value)}，` +
      `阈值 ${OPERATOR_LABELS[rule.operator] ?? rule.operator} ${rule.threshold}`
    const event = await prisma.alertEvent.create({
      data: {
        ruleId: rule.id,
        ruleName: rule.name,
        datasetId: rule.datasetId,
        value,
        threshold: rule.threshold,
        message,
        status: 0,
        tenantId: rule.tenantId,
      },
    })
    eventId = event.id
    if (rule.webhookUrl) {
      await sendWebhook(rule.webhookUrl, {
        ruleId: rule.id,
        ruleName: rule.name,
        datasetId: rule.datasetId,
        value,
        threshold: rule.threshold,
        message,
        triggeredAt: now.toISOString(),
      })
    }
  }

  await prisma.alertRule.update({
    where: { id: rule.id },
    data: { lastRunAt: now, lastValue: value },
  })

  return { value, triggered, eventId }
}

/** 手动立即执行一条规则 (HTTP 请求内) */
export async function runRuleNow(id: number) {
  const rule = await getRuleOrThrow(id)
  return executeRuleEvaluation(rule, new Date())
}

/** 定时评估所有到期规则 (scheduler 调用, 无 HTTP 上下文) */
export async function evaluateDueAlertRules(now: Date = new Date()): Promise<void> {
  const rules = await prisma.alertRule.findMany({
    where: { enabled: true, deleted: false },
  })
  for (const rule of rules) {
    if (!matchCron(rule.cron, now)) continue
    // 同一分钟内不重复评估 (服务重启 / 多次 tick)
    if (rule.lastRunAt && isSameMinute(rule.lastRunAt, now)) continue
    try {
      await executeRuleEvaluation(rule, now)
    } catch (e) {
      recordSchedulerFailure('alert')
      logger.error(
        {
          module: 'alert',
          action: 'evaluate',
          ruleId: rule.id,
          ruleName: rule.name,
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '告警规则评估失败',
      )
    }
  }
}

/** Webhook 回调: 使用 Node 内置 fetch, 5s 超时, 失败不阻断评估 */
async function sendWebhook(url: string, payload: Record<string, unknown>): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    // 🔑 SSRF 防护: 只允许 http/https，且目标不能是内网/保留地址
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('webhook 仅支持 http/https')
    }
    await assertSafeDbHost(parsed.hostname)

    const fetchFn = (globalThis as unknown as { fetch?: typeof fetch }).fetch
    if (typeof fetchFn !== 'function') return
    await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch (e) {
    logger.warn({ url, err: e }, '告警 webhook 发送失败')
  } finally {
    clearTimeout(timer)
  }
}
