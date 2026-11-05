/**
 * ============================================================================
 * 日志/事件表归档清理策略 (纯函数, 便于单测)
 * ============================================================================
 * operation_logs / usage_events / dashboard_versions 是只增不删的表, 长期运行
 * 会无限膨胀。这里按"保留期 (TTL)"做每日分批删除:
 *   - 保留天数可通过环境变量配置 (默认 operation_logs 180 天, usage_events 365 天,
 *     dashboard_versions 90 天)
 *   - 分批删除, 避免一次性大事务锁表 / 长事务
 *   - 仅做时间维度清理, 不改动任何业务字段与业务行为
 *
 * 本文件不依赖 prisma / logger, 仅提供纯计算, 实际删除见 archive-task.ts。
 * ============================================================================
 */

/** 可归档清理的表 (Prisma delegate 名称) */
export type ArchiveTable = 'operationLogs' | 'usageEvents' | 'dashboardVersions'

/** 单张表的清理计划 */
export interface ArchiveTablePlan {
  /** Prisma 模型名 */
  table: ArchiveTable
  /** 数据库表名 (日志/展示用) */
  tableName: string
  /** 保留天数 */
  retentionDays: number
  /** 单批删除条数 */
  batchSize: number
}

/** 各表默认保留天数 */
export const DEFAULT_RETENTION_DAYS: Record<ArchiveTable, number> = {
  operationLogs: 180,
  usageEvents: 365,
  dashboardVersions: 90,
}

/** 各表数据库表名 */
const TABLE_NAMES: Record<ArchiveTable, string> = {
  operationLogs: 'operation_logs',
  usageEvents: 'usage_events',
  dashboardVersions: 'dashboard_versions',
}

/** 默认每日执行小时 (凌晨 3 点, 业务低峰) */
export const DEFAULT_RUN_HOUR = 3

/** 默认单批删除条数 */
export const DEFAULT_BATCH_SIZE = 1000

/** 默认单次任务最多执行批次数 (防止一次 tick 执行过久) */
export const DEFAULT_MAX_BATCHES = 50

const DAY_MS = 24 * 60 * 60 * 1000

/** 解析正整数, 非法值回退默认值 */
export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/** 解析 0-23 的整点小时, 非法值回退默认值 */
export function parseRunHour(raw: string | undefined, fallback = DEFAULT_RUN_HOUR): number {
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 23) return fallback
  return Math.floor(value)
}

/** 归档开关: 仅显式 false/0/off/no 时关闭 (默认开启) */
export function isArchiveEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.ARCHIVE_ENABLED ?? '').trim().toLowerCase()
  return !['false', '0', 'off', 'no'].includes(raw)
}

/** 计算保留期截止时间: createdAt < cutoff 的记录可被清理 */
export function computeCutoff(now: Date, retentionDays: number): Date {
  const days = Math.max(1, Math.floor(retentionDays))
  return new Date(now.getTime() - days * DAY_MS)
}

/** 读取每日执行小时 */
export function getArchiveRunHour(env: NodeJS.ProcessEnv = process.env): number {
  return parseRunHour(env.ARCHIVE_RUN_HOUR)
}

/** 读取单次任务最多执行批次数 */
export function getArchiveMaxBatches(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.ARCHIVE_MAX_BATCHES, DEFAULT_MAX_BATCHES)
}

/**
 * 根据环境变量构造清理计划
 * - ARCHIVE_ENABLED=false 时返回空数组 (关闭归档)
 * - OPERATION_LOG_RETENTION_DAYS / USAGE_EVENT_RETENTION_DAYS /
 *   DASHBOARD_VERSION_RETENTION_DAYS 分别控制三张表的保留天数
 * - ARCHIVE_BATCH_SIZE 控制单批删除条数
 */
export function buildArchivePlan(env: NodeJS.ProcessEnv = process.env): ArchiveTablePlan[] {
  if (!isArchiveEnabled(env)) return []

  const batchSize = parsePositiveInt(env.ARCHIVE_BATCH_SIZE, DEFAULT_BATCH_SIZE)
  const retention: Record<ArchiveTable, number> = {
    operationLogs: parsePositiveInt(
      env.OPERATION_LOG_RETENTION_DAYS,
      DEFAULT_RETENTION_DAYS.operationLogs,
    ),
    usageEvents: parsePositiveInt(
      env.USAGE_EVENT_RETENTION_DAYS,
      DEFAULT_RETENTION_DAYS.usageEvents,
    ),
    dashboardVersions: parsePositiveInt(
      env.DASHBOARD_VERSION_RETENTION_DAYS,
      DEFAULT_RETENTION_DAYS.dashboardVersions,
    ),
  }

  return (Object.keys(retention) as ArchiveTable[]).map((table) => ({
    table,
    tableName: TABLE_NAMES[table],
    retentionDays: retention[table],
    batchSize,
  }))
}

/** 日期键 (YYYY-MM-DD), 用于标记当天是否已执行过 */
export function formatDateKey(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 判断本次 tick 是否应执行归档任务
 * - 到达配置的整点小时后才执行
 * - 同一天只执行一次 (通过 lastRunDateKey 去重)
 */
export function shouldRunDaily(now: Date, runHour: number, lastRunDateKey: string): boolean {
  if (now.getHours() < runHour) return false
  return formatDateKey(now) !== lastRunDateKey
}
