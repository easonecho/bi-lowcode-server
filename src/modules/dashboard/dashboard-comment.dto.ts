/**
 * 看板协作评论模块 DTO
 */
import { z } from 'zod'
import { paginationSchema } from '../../middleware/validate'

/** 修复 z.coerce.boolean() 把 'false' 当 truthy 的 bug: 'false' -> false, 'true' -> true */
const booleanParam = z.preprocess((val) => {
  if (typeof val === 'boolean') return val
  if (val === 'true') return true
  if (val === 'false') return false
  return undefined
}, z.boolean().optional())

/** 评论内容: 去首尾空白后 1~2000 字符 */
const contentSchema = z.string().trim().min(1, '评论内容不能为空').max(2000, '评论内容最多 2000 字')

export const listDashboardCommentSchema = paginationSchema.extend({
  query: paginationSchema.shape.query.extend({
    /** 组件 ID; 传空串表示仅看板整体评论, 不传表示全部 */
    componentId: z.string().max(100).optional(),
    resolved: booleanParam,
  }),
})

const dashboardCommentParams = z.object({
  id: z.coerce.number().int().positive(),
  commentId: z.coerce.number().int().positive(),
})

export const createDashboardCommentSchema = z.object({
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: z.object({
    content: contentSchema,
    /** 画布组件 ID; 不传导 null, 表示针对整个看板 */
    componentId: z.string().max(100).nullable().optional(),
  }),
})

export const updateDashboardCommentSchema = z.object({
  params: dashboardCommentParams,
  body: z
    .object({
      content: contentSchema.optional(),
      resolved: z.boolean().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, '至少提供一个字段'),
})

export const dashboardCommentIdSchema = z.object({ params: dashboardCommentParams })

export type ListDashboardCommentQuery = z.infer<typeof listDashboardCommentSchema>['query']
export type CreateDashboardCommentInput = z.infer<typeof createDashboardCommentSchema>['body']
export type UpdateDashboardCommentInput = z.infer<typeof updateDashboardCommentSchema>['body']
