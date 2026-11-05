/**
 * ============================================================================
 * 指标端点 Routes
 * ============================================================================
 * GET /metrics - Prometheus 抓取端点 (文本格式)
 *   - METRICS_ENABLED=false 可关闭 (关闭后返回 404)
 *   - 生产环境需配置 METRICS_TOKEN, 通过 Authorization: Bearer <token> 或 ?token= 访问
 * ============================================================================
 */
import Router from '@koa/router'
import { Context } from 'koa'
import { config } from '../../config'
import { checkMetricsAccess, extractMetricsToken } from '../../utils/metrics-auth'
import { renderMetrics } from '../../utils/metrics'

const router = new Router()

router.get('/metrics', async (ctx: Context) => {
  if (!config.metricsEnabled) {
    ctx.status = 404
    ctx.body = { code: 404, message: '指标端点已关闭', data: undefined }
    return
  }

  const access = checkMetricsAccess({
    configuredToken: config.metricsToken,
    providedToken: extractMetricsToken(ctx.headers.authorization, ctx.query.token),
    nodeEnv: config.nodeEnv,
  })
  if (access === 'unauthorized') {
    ctx.status = 401
    ctx.set('WWW-Authenticate', 'Bearer realm="metrics"')
    ctx.body = { code: 401, message: '指标端点需要有效的访问令牌', data: undefined }
    return
  }
  if (access === 'disabled-in-production') {
    ctx.status = 403
    ctx.body = {
      code: 403,
      message: '生产环境必须配置 METRICS_TOKEN 后才能访问指标端点',
      data: undefined,
    }
    return
  }

  ctx.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  ctx.set('Cache-Control', 'no-store')
  ctx.body = renderMetrics()
})

export default router
