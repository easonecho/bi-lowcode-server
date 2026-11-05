/**
 * 租户模块 DTO
 */
import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'

export const listTenantSchema = paginationSchema.extend({
  query: paginationSchema.shape.query.extend({
    keyword: z.string().max(100).optional(),
    status: z.coerce.number().int().min(0).max(1).optional(),
  }),
})

export const createTenantSchema = z.object({
  body: z.object({
    code: z
      .string()
      .min(2, '租户编码至少 2 位')
      .max(50)
      .regex(/^[a-zA-Z0-9_-]+$/, '租户编码只能包含字母、数字、下划线和中划线'),
    name: z.string().min(1, '租户名称不能为空').max(100),
    contact: z.string().max(100).optional(),
    expiredAt: z.string().datetime({ offset: true }).nullable().optional(),
    maxUsers: z.number().int().positive().nullable().optional(),
    remark: z.string().max(200).optional(),
  }),
})

export const updateTenantSchema = idParamSchema.extend({
  body: z
    .object({
      name: z.string().min(1).max(100).optional(),
      status: z.number().int().min(0).max(1).optional(),
      contact: z.string().max(100).nullable().optional(),
      expiredAt: z.string().datetime({ offset: true }).nullable().optional(),
      maxUsers: z.number().int().positive().nullable().optional(),
      remark: z.string().max(200).nullable().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, '至少提供一个字段'),
})

export type CreateTenantInput = z.infer<typeof createTenantSchema>['body']
export type UpdateTenantInput = z.infer<typeof updateTenantSchema>['body']
