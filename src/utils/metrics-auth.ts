/**
 * ============================================================================
 * Prometheus 指标端点鉴权
 * ============================================================================
 * 规则:
 *   - 配置 METRICS_TOKEN: 必须携带 Authorization: Bearer <token> 或 ?token=
 *   - 未配置且生产环境: 拒绝访问 (403), 避免指标裸奔
 *   - 未配置且非生产环境: 放行, 方便本地抓取调试
 * ============================================================================
 */
import { timingSafeEqual } from 'node:crypto'

export type MetricsAccess = 'ok' | 'unauthorized' | 'disabled-in-production'

/** 从 Authorization 头 / query 中提取 token */
export function extractMetricsToken(
  authorization: string | undefined,
  queryToken: string | string[] | undefined,
): string {
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim()
  }
  if (typeof queryToken === 'string') return queryToken.trim()
  return ''
}

/** 定长比较, 避免时序侧信道; 长度不同直接失败 */
export function isValidMetricsToken(provided: string, expected: string): boolean {
  if (!provided || !expected || provided.length !== expected.length) return false
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
  } catch {
    return false
  }
}

export function checkMetricsAccess(options: {
  configuredToken: string
  providedToken: string
  nodeEnv: string
}): MetricsAccess {
  const expected = options.configuredToken.trim()
  if (expected) {
    return isValidMetricsToken(options.providedToken, expected) ? 'ok' : 'unauthorized'
  }
  return options.nodeEnv === 'production' ? 'disabled-in-production' : 'ok'
}
