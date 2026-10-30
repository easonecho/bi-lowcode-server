/**
 * ============================================================================
 * 日志/事件表归档清理任务 (实际执行)
 * ============================================================================
 * - 按 archive.ts 生成的计划, 分批删除超过保留期的记录
 * - 由 scheduler 每日执行一次 (runArchiveIfDue), 避免每分钟 tick 重复跑
 * - 单批删除可避免大事务锁表; 单次任务限制最大批次数, 防止占用过久
 * ============================================================================
 */
import { prisma } from '../config/prisma'
import logger from './logger'
import { recordSchedulerFailure } from './metrics'
import {
  buildArchivePlan,
  computeCutoff,
  formatDateKey,
  getArchiveMaxBatches,
  getArchiveRunHour,
  isArchiveEnabled,
  shouldRunDaily,
  type ArchiveTablePlan,
} from './archive'

/** 单表清理结果 */
export interface ArchiveTableResult {
  table: string
  retentionDays: number
  deleted: number
  batches: number
}

let lastArchiveDateKey = ''

/** 查询一批待清理记录的 ID */
async function findOldIds(plan: ArchiveTablePlan, cutoff: Date): Promise<number[]> {
  switch (plan.table) {
    case 'operationLogs': {
      const rows = await prisma.operationLog.findMany({
        where: { createdAt: { lt: cutoff } },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: plan.batchSize,
      })
      return rows.map((row) => row.id)
    }
    case 'usageEvents': {
      const rows = await prisma.usageEvent.findMany({
        where: { createdAt: { lt: cutoff } },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: plan.batchSize,
      })
      return rows.map((row) => row.id)
    }
    case 'dashboardVersions': {
      const rows = await prisma.dashboardVersion.findMany({
        where: { createdAt: { lt: cutoff } },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: plan.batchSize,
      })
      return rows.map((row) => row.id)
    }
    default:
      return []
  }
}

/** 按 ID 批量删除 */
async function deleteByIds(plan: ArchiveTablePlan, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0
  const where = { id: { in: ids } }
  switch (plan.table) {
    case 'operationLogs':
      return (await prisma.operationLog.deleteMany({ where })).count
    case 'usageEvents':
      return (await prisma.usageEvent.deleteMany({ where })).count
    case 'dashboardVersions':
      return (await prisma.dashboardVersion.deleteMany({ where })).count
    default:
      return 0
  }
}

/** 执行一次全量归档 (所有表) */
export async function runArchiveTask(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ArchiveTableResult[]> {
  const plan = buildArchivePlan(env)
  if (plan.length === 0) return []

  const maxBatches = getArchiveMaxBatches(env)
  const results: ArchiveTableResult[] = []

  for (const item of plan) {
    const cutoff = computeCutoff(now, item.retentionDays)
    let deleted = 0
    let batches = 0

    while (batches < maxBatches) {
      const ids = await findOldIds(item, cutoff)
      if (ids.length === 0) break
      deleted += await deleteByIds(item, ids)
      batches += 1
      if (ids.length < item.batchSize) break
    }

    results.push({ table: item.tableName, retentionDays: item.retentionDays, deleted, batches })
    logger.info(
      {
        module: 'archive',
        action: 'purge',
        table: item.tableName,
        retentionDays: item.retentionDays,
        cutoff: cutoff.toISOString(),
        deleted,
        batches,
      },
      '历史数据归档清理完成',
    )
  }

  return results
}

/**
 * 每日执行入口 (scheduler 每分钟调用)
 * - 未开启归档 / 未到执行小时 / 当天已执行 → 直接返回 null
 * - 先标记当天已执行, 防止并发 tick 重复触发
 */
export async function runArchiveIfDue(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ArchiveTableResult[] | null> {
  if (!isArchiveEnabled(env)) return null
  if (!shouldRunDaily(now, getArchiveRunHour(env), lastArchiveDateKey)) return null

  lastArchiveDateKey = formatDateKey(now)
  try {
    return await runArchiveTask(now, env)
  } catch (err) {
    recordSchedulerFailure('archive')
    logger.error(
      {
        module: 'archive',
        action: 'purge',
        reason: err instanceof Error ? err.message : String(err),
        err,
      },
      '历史数据归档清理失败',
    )
    return null
  }
}

/** 重置内部状态 (单测用) */
export function resetArchiveState(): void {
  lastArchiveDateKey = ''
}
