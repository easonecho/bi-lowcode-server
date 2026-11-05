/**
 * 前端可观测性上报 Routes
 *   POST /api/client-metrics  异常 / Web Vitals 上报 (公开, 按 IP 限流)
 */
import Router from '@koa/router'
import { Context } from 'koa'
import { rateLimit } from '../../middleware/rate-limit'
import { validate } from '../../middleware/validate'
import { getClientIp } from '../../utils/ip'
import { clientMetricsSchema, type ClientMetricPayload } from './client-metrics.dto'
import { recordClientMetric } from './client-metrics.service'

const router = new Router({ prefix: '/api/client-metrics' })

const clientMetricsRateLimit = rateLimit({
  max: 30,
  intervalMs: 60_000,
  scope: 'client-metrics',
  message: '上报过于频繁，请稍后再试',
})

router.post('/', clientMetricsRateLimit, validate(clientMetricsSchema), (ctx: Context) => {
  const payload = ctx.request.body as ClientMetricPayload
  recordClientMetric(payload, {
    ip: getClientIp(ctx),
    userAgent: ctx.headers['user-agent'],
  })
  ctx.status = 204
})

export default router
