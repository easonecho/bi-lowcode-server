/**
 * 使用分析 DTO (zod)
 * 路由: /api/usage/overview
 */
import { z } from 'zod'

/** 概览查询: 统计近 N 天 (默认 30, 最多 180) */
export const usageOverviewSchema = z.object({
  query: z.object({
    days: z.coerce.number().int().min(1).max(180).default(30),
  }),
})

export type UsageOverviewQuery = z.infer<typeof usageOverviewSchema>['query']
