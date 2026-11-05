/**
 * ============================================================================
 * 前端可观测性上报
 * ============================================================================
 * 接收前端异常与 Web Vitals, 写入结构化日志与 Prometheus 计数器。
 * 仅记录白名单字段, 不落库, 避免公开端点成为存储攻击面。
 * ============================================================================
 */
import logger from '../../utils/logger'
import { incCounter } from '../../utils/metrics'
import type { ClientMetricPayload } from './client-metrics.dto'

export interface ClientMetricMeta {
  ip: string
  userAgent?: string
}

export function recordClientMetric(payload: ClientMetricPayload, meta: ClientMetricMeta): void {
  if (payload.kind === 'error') {
    incCounter('bi_client_errors_total', { source: payload.source, level: payload.level })
    logger.warn(
      {
        clientMetric: 'error',
        source: payload.source,
        level: payload.level,
        message: payload.message,
        stack: payload.stack,
        route: payload.route,
        ip: meta.ip,
        userAgent: meta.userAgent,
      },
      '前端异常上报',
    )
    return
  }

  logger.info(
    {
      clientMetric: 'vitals',
      route: payload.route,
      lcpMs: payload.lcpMs,
      fcpMs: payload.fcpMs,
      ttfbMs: payload.ttfbMs,
      cls: payload.cls,
      ip: meta.ip,
      userAgent: meta.userAgent,
    },
    '前端性能指标',
  )
}
