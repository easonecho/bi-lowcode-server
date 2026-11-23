/**
 * 看板列表排序
 *
 * - createdAt / updatedAt: 倒序（最近优先）
 * - name: 正序
 * - 非法字段回落到默认的 createdAt
 */
export const DASHBOARD_SORT_FIELDS = ['createdAt', 'updatedAt', 'name'] as const

export type DashboardSortBy = (typeof DASHBOARD_SORT_FIELDS)[number]

/** 校验并归一化排序字段 */
export function resolveDashboardSortBy(value?: string | null): DashboardSortBy {
  return DASHBOARD_SORT_FIELDS.includes(value as DashboardSortBy)
    ? (value as DashboardSortBy)
    : 'createdAt'
}

/** 生成 Prisma orderBy（日期倒序、名称正序） */
export function buildDashboardOrderBy(value?: string | null): {
  createdAt?: 'desc'
  updatedAt?: 'desc'
  name?: 'asc'
} {
  const sortBy = resolveDashboardSortBy(value)
  if (sortBy === 'updatedAt') return { updatedAt: 'desc' }
  if (sortBy === 'name') return { name: 'asc' }
  return { createdAt: 'desc' }
}
