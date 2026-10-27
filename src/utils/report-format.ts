/**
 * 定时报表投递的纯函数工具 (便于单测)
 */

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 生成投递标题: 【定时报表】看板名 2026-10-27 09:00 */
export function formatReportTitle(dashboardName: string, date: Date): string {
  const stamp =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return `【定时报表】${dashboardName} ${stamp}`
}

/** 截断报表行数据, 并标记是否发生截断 */
export function truncateRows<T>(rows: T[], maxRows: number): { rows: T[]; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxRows))
  if (!Array.isArray(rows) || rows.length <= limit) {
    return { rows: Array.isArray(rows) ? rows : [], truncated: false }
  }
  return { rows: rows.slice(0, limit), truncated: true }
}
