/**
 * 仪表板模块 DTO
 */
import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'

/** 修复 z.coerce.boolean() 把 'false' 当 truthy 的 bug: 'false' -> false, 'true' -> true */
const booleanParam = z.preprocess((val) => {
  if (typeof val === 'boolean') return val
  if (val === 'true') return true
  if (val === 'false') return false
  return undefined
}, z.boolean().optional())

export const listDashboardSchema = paginationSchema.extend({
  query: paginationSchema.shape.query.extend({
    status: z.coerce.number().int().min(0).max(1).optional(),
    isPublic: booleanParam,
    onlyFavorites: booleanParam,
    groupId: z.coerce.number().int().optional(), // P2-3: 按分组筛选
    ungrouped: booleanParam, // P2-3: 仅未分组
    // 列表排序字段（日期倒序 / 名称正序）
    sortBy: z.enum(['createdAt', 'updatedAt', 'name']).optional(),
  }),
})

export const createDashboardSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, '名称不能为空').max(100),
    description: z.string().max(500).optional(),
    layout: z.record(z.unknown()).optional(),
    thumbnail: z.string().optional(),
    isPublic: booleanParam.default(false),
    groupId: z.number().int().nullable().optional(), // P2-3: 创建时指定分组
  }),
})

export const updateDashboardSchema = idParamSchema.extend({
  body: z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(500).nullable().optional(),
      layout: z.record(z.unknown()).nullable().optional(),
      thumbnail: z.string().nullable().optional(),
      status: z.coerce.number().int().min(0).max(1).optional(),
      isPublic: booleanParam,
      groupId: z.number().int().nullable().optional(), // P2-3: 移动到分组 (null=移出分组)
      // 🔑 乐观锁：前端保存时携带加载/上次保存时的 version，不匹配则返回冲突
      version: z.coerce.number().int().min(1).optional(),
    })
    .refine((d) => Object.keys(d).length > 0, '至少提供一个字段'),
})

export type CreateDashboardInput = z.infer<typeof createDashboardSchema>['body']
export type UpdateDashboardInput = z.infer<typeof updateDashboardSchema>['body']

// 看板级授权 (ACL): 整体替换, 单次最多 200 条
export const dashboardAclSchema = idParamSchema.extend({
  body: z.object({
    items: z
      .array(
        z.object({
          subjectType: z.enum(['user', 'role']),
          subjectId: z.coerce.number().int().positive(),
          permission: z.enum(['view', 'edit']).default('view'),
        }),
      )
      .max(200),
  }),
})
