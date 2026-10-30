/**
 * ============================================================================
 * 指标端点 Routes
 * ============================================================================
 * GET /metrics - Prometheus 抓取端点 (文本格式, 无需认证)
 * 通过 METRICS_ENABLED=false 可关闭 (关闭后返回 404)
 * ============================================================================
 */
import Router from '@koa/router'
import { Context } from 'koa'
import { config } from '../../config'
import { renderMetrics } from '../../utils/metrics'

const router = new Router()

router.get('/metrics', async (ctx: Context) => {
  if (!config.metricsEnabled) {
    ctx.status = 404
    ctx.body = { code: 404, message: '指标端点已关闭', data: undefined }
    return
  }
  ctx.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  ctx.body = renderMetrics()
})

export default router
