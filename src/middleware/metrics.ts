/**
 * ============================================================================
 * BI 低代码平台 - 指标采集中间件
 * ============================================================================
 * 在响应完成后记录请求计数与耗时直方图。
 * 路由标签优先取 @koa/router 命中的路由模板 (如 /api/datasets/:id), 避免
 * 把 URL 中的数字 ID 带入标签导致时间序列爆炸。
 * ============================================================================
 */
import { Context, Next } from 'koa'
import { recordHttpRequest } from '../utils/metrics'

/** 把未命中路由的路径中的动态片段归一化 (数字 / UUID → :id) */
function normalizePath(path: string): string {
  return path
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
}

/** 获取请求路由标签 */
function getRouteLabel(ctx: Context): string {
  const matched = (ctx as unknown as { _matchedRoute?: string })._matchedRoute
  if (matched) return matched
  return normalizePath(ctx.path)
}

/** 指标采集中间件 */
export async function metricsMiddleware(ctx: Context, next: Next): Promise<void> {
  const startedAt = process.hrtime.bigint()
  let status = ctx.status
  try {
    await next()
    status = ctx.status
  } catch (err) {
    // 异常在冒泡到外层 errorHandler 之前 finally 就会执行, 此时 ctx.status 仍是默认
    // 404, 因此这里直接从异常上读取真实状态码 (BizException.statusCode / err.status)
    const e = err as { statusCode?: number; status?: number }
    status = e?.statusCode || e?.status || 500
    throw err
  } finally {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6
    recordHttpRequest(ctx.method, getRouteLabel(ctx), status, durationMs)
  }
}
