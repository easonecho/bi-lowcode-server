import { z } from 'zod'

/** 去掉控制字符并截断, 避免日志注入/超长 payload 占用存储 */
export function sanitizeClientText(value: string, maxLength: number): string {
  // eslint-disable-next-line no-control-regex -- 有意匹配控制字符用于清洗
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, maxLength)
}

const clientErrorSchema = z.object({
  kind: z.literal('error'),
  source: z.enum(['window-error', 'unhandledrejection', 'vue-error']),
  level: z.enum(['error', 'warning']).default('error'),
  message: z
    .string()
    .min(1)
    .max(2000)
    .transform((value) => sanitizeClientText(value, 500)),
  stack: z
    .string()
    .max(8000)
    .optional()
    .transform((value) => (value ? sanitizeClientText(value, 3000) : undefined)),
  route: z
    .string()
    .max(500)
    .optional()
    .transform((value) => (value ? sanitizeClientText(value, 200) : undefined)),
})

const clientVitalsSchema = z.object({
  kind: z.literal('vitals'),
  route: z
    .string()
    .max(500)
    .transform((value) => sanitizeClientText(value, 200)),
  lcpMs: z.number().finite().nonnegative().max(600000).optional(),
  fcpMs: z.number().finite().nonnegative().max(600000).optional(),
  ttfbMs: z.number().finite().nonnegative().max(600000).optional(),
  cls: z.number().finite().nonnegative().max(100).optional(),
})

export const clientMetricsSchema = z.object({
  body: z.discriminatedUnion('kind', [clientErrorSchema, clientVitalsSchema]),
})

export type ClientMetricPayload = z.infer<typeof clientMetricsSchema>['body']
