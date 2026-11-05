/**
 * ============================================================================
 * 看板版本保留策略 (纯函数, 便于单测)
 * ============================================================================
 * 版本快照只增不删会持续占用存储, 这里提供份数上限:
 *   - 每个看板仅保留最新 N 个未删除版本 (手动保存 / 恢复前自动备份均生效)
 *   - 份数通过 DASHBOARD_VERSION_RETENTION_COUNT 配置, 0 表示不限制
 *   - 时间维度 (默认 90 天) 由 archive.ts 的每日归档任务分批清理
 * ============================================================================
 */

/** 默认保留份数 */
export const DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT = 30

/** 份数上限保护, 防止配置过大导致清理失效 */
export const MAX_DASHBOARD_VERSION_RETENTION_COUNT = 500

/** 解析保留份数: 缺省/非法值回退默认, 0 表示不限制 */
export function getDashboardVersionRetentionCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.DASHBOARD_VERSION_RETENTION_COUNT ?? '').trim()
  if (!raw) return DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT
  return Math.min(MAX_DASHBOARD_VERSION_RETENTION_COUNT, Math.floor(parsed))
}

/**
 * 选出需要清理的版本 ID。
 * @param versions 按 versionNo 倒序排列的版本列表 (最新在前)
 * @param options.maxCount 保留份数, <=0 时不清理
 * @param options.keepIds 受保护版本 (如正在恢复的目标版本), 不参与清理
 */
export function selectVersionsToPrune(
  versions: { id: number }[],
  options: { maxCount: number; keepIds?: number[] },
): number[] {
  if (options.maxCount <= 0) return []
  const protectedIds = new Set(options.keepIds ?? [])
  const candidates = versions.filter((version) => !protectedIds.has(version.id))
  return candidates.slice(options.maxCount).map((version) => version.id)
}
