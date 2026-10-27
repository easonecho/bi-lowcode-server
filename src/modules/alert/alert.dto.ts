/**
 * 告警订阅 DTO (zod)
 */
import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'

const aggregateEnum = z.enum(['count', 'sum', 'avg', 'max', 'min'])
const operatorEnum = z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'ne'])

const cronSchema = z
  .string()
  .trim()
  .refine((value) => value.split(/\s+/).length === 5, 'cron 表达式应为 5 段')
  .refine((value) => /^[\d*/,/\-\s]+$/.test(value), 'cron 表达式包含非法字符')

const ruleBodySchema = z.object({
  name: z.string().min(1).max(100),
  datasetId: z.coerce.number().int().positive(),
  field: z.string().max(100).nullable().optional(),
  aggregate: aggregateEnum.default('count'),
  operator: operatorEnum.default('gt'),
  threshold: z.coerce.number().finite(),
  cron: cronSchema.default('0 * * * *'),
  enabled: z.boolean().optional().default(true),
  webhookUrl: z.string().max(500).nullable().optional(),
})

const updateRuleBodySchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    datasetId: z.coerce.number().int().positive().optional(),
    field: z.string().max(100).nullable().optional(),
    aggregate: aggregateEnum.optional(),
    operator: operatorEnum.optional(),
    threshold: z.coerce.number().finite().optional(),
    cron: cronSchema.optional(),
    enabled: z.boolean().optional(),
    webhookUrl: z.string().max(500).nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, '至少提供一个字段')

export const listAlertRulesSchema = z.object({
  query: z.object({
    datasetId: z.coerce.number().int().positive(),
  }),
})

export const createAlertRuleSchema = z.object({
  body: ruleBodySchema,
})

export const updateAlertRuleSchema = idParamSchema.extend({
  body: updateRuleBodySchema,
})

export const alertRuleIdSchema = idParamSchema

export const listAlertEventsSchema = z.object({
  query: paginationSchema.shape.query.extend({
    ruleId: z.coerce.number().int().positive().optional(),
    datasetId: z.coerce.number().int().positive().optional(),
    status: z.coerce.number().int().min(0).max(1).optional(),
  }),
})

export const markEventsReadSchema = z.object({
  body: z
    .object({
      datasetId: z.coerce.number().int().positive().optional(),
    })
    .optional(),
})

export type CreateAlertRuleInput = z.infer<typeof ruleBodySchema>
export type UpdateAlertRuleInput = z.infer<typeof updateRuleBodySchema>
export type ListAlertEventsQuery = z.infer<typeof listAlertEventsSchema>['query']
