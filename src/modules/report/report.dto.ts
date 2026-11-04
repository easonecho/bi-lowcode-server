/**
 * 定时报表订阅 DTO (zod)
 */
import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'

const cronSchema = z
  .string()
  .trim()
  .refine((value) => value.split(/\s+/).length === 5, 'cron 表达式应为 5 段')
  .refine((value) => /^[\d*/,/\-\s]+$/.test(value), 'cron 表达式包含非法字符')

const channelEnum = z.enum(['inbox', 'webhook', 'email', 'wecom', 'dingtalk'])

const subscriptionBodySchema = z.object({
  name: z.string().min(1).max(100),
  dashboardId: z.coerce.number().int().positive(),
  cron: cronSchema.default('0 9 * * *'),
  recipients: z.string().max(500).nullable().optional(),
  channel: channelEnum.default('inbox'),
  webhookUrl: z.string().url().max(500).nullable().optional(),
  webhookSecret: z.string().trim().max(255).nullable().optional(),
  enabled: z.boolean().optional().default(true),
})

const updateSubscriptionBodySchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    dashboardId: z.coerce.number().int().positive().optional(),
    cron: cronSchema.optional(),
    recipients: z.string().max(500).nullable().optional(),
    channel: channelEnum.optional(),
    webhookUrl: z.string().url().max(500).nullable().optional(),
    webhookSecret: z.string().trim().max(255).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, '至少提供一个字段')

export const listSubscriptionsSchema = z.object({
  query: z.object({
    dashboardId: z.coerce.number().int().positive(),
  }),
})

export const createSubscriptionSchema = z.object({
  body: subscriptionBodySchema,
})

export const updateSubscriptionSchema = idParamSchema.extend({
  body: updateSubscriptionBodySchema,
})

export const subscriptionIdSchema = idParamSchema

export const listDeliveriesSchema = z.object({
  query: paginationSchema.shape.query.extend({
    subscriptionId: z.coerce.number().int().positive().optional(),
    dashboardId: z.coerce.number().int().positive().optional(),
    unreadOnly: z.coerce.boolean().optional(),
  }),
})

export const deliveryIdSchema = idParamSchema

export type CreateSubscriptionInput = z.infer<typeof subscriptionBodySchema>
export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionBodySchema>
export type ListDeliveriesQuery = z.infer<typeof listDeliveriesSchema>['query']
