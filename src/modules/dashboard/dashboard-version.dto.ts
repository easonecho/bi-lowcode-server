/**
 * 看板版本管理 DTO (zod)
 * 路由: /api/dashboards/:id/versions
 */
import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'

/** 版本列表查询 (分页 + 关键字匹配版本备注/名称) */
export const listVersionsSchema = idParamSchema.extend({
  query: paginationSchema.shape.query,
})

/** 手动保存版本: 仅需可选备注 */
export const createVersionSchema = idParamSchema.extend({
  body: z.object({
    remark: z.string().max(500).nullable().optional(),
  }),
})

/** 版本操作: 需同时校验看板 ID 与版本 ID */
export const versionIdSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive(),
    versionId: z.coerce.number().int().positive(),
  }),
})

export type CreateVersionInput = z.infer<typeof createVersionSchema>['body']
