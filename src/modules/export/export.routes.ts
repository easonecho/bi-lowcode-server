/**
 * 数据导出模块 Routes (P1: 新增 xlsx)
 */
import Router from '@koa/router'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { exportDatasetSchema, exportChartSchema, exportDashboardPdfSchema } from './export.dto'
import { exportService, type ExportStreamResult } from './export.service'
import { buildCanvasPdf, buildReportPdfFilename } from '../../utils/report-pdf'
import logger from '../../utils/logger'
import { recordExportFailure } from '../../utils/metrics'
import type { Context } from 'koa'

const router = new Router({ prefix: '/api/export' })

function setDownloadHeaders(ctx: Context, r: ExportStreamResult) {
  ctx.set('Content-Type', r.contentType)
  ctx.set(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(r.filename)}"; filename*=UTF-8''${encodeURIComponent(r.filename)}`,
  )
  // 导出上限提示: 前端读取响应头后提示用户「已截断, 请缩小筛选范围」
  ctx.set('X-Export-Row-Count', String(r.rowCount))
  ctx.set('X-Export-Truncated', r.truncated ? '1' : '0')
  ctx.set('X-Export-Limit', String(r.limit))
  ctx.set('Cache-Control', 'no-store')
  // 流式响应不设置 Content-Length, 由 Koa 直接管道输出, 避免整份文件驻留内存
  ctx.body = r.stream
}

/**
 * 导出失败统一告警日志 + 指标计数
 * 结构化字段便于日志平台按 module/action 聚合与告警
 */
function withExportTracking(
  type: 'dataset' | 'chart',
  format: string,
  handler: (ctx: Context) => Promise<void>,
) {
  return async (ctx: Context): Promise<void> => {
    const startedAt = Date.now()
    try {
      await handler(ctx)
    } catch (err) {
      recordExportFailure(type, format)
      logger.error(
        {
          module: 'export',
          action: 'export',
          type,
          format,
          targetId: ctx.params.id,
          userId: (ctx.state.user as { userId?: number } | undefined)?.userId,
          reason: err instanceof Error ? err.message : String(err),
          duration: Date.now() - startedAt,
          err,
        },
        '数据导出失败',
      )
      throw err
    }
  }
}

/** POST /api/export/dataset/:id/csv */
router.post(
  '/dataset/:id/csv',
  requirePermission('dataset:view'),
  validate(exportDatasetSchema),
  withExportTracking('dataset', 'csv', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamDatasetExport(ctx.params.id as any, 'csv', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/dataset/:id/json */
router.post(
  '/dataset/:id/json',
  requirePermission('dataset:view'),
  validate(exportDatasetSchema),
  withExportTracking('dataset', 'json', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamDatasetExport(ctx.params.id as any, 'json', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/dataset/:id/xlsx */
router.post(
  '/dataset/:id/xlsx',
  requirePermission('dataset:view'),
  validate(exportDatasetSchema),
  withExportTracking('dataset', 'xlsx', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamDatasetExport(ctx.params.id as any, 'xlsx', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/chart/:id/csv */
router.post(
  '/chart/:id/csv',
  requirePermission('chart:view'),
  validate(exportChartSchema),
  withExportTracking('chart', 'csv', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamChartExport(ctx.params.id as any, 'csv', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/chart/:id/json */
router.post(
  '/chart/:id/json',
  requirePermission('chart:view'),
  validate(exportChartSchema),
  withExportTracking('chart', 'json', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamChartExport(ctx.params.id as any, 'json', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/chart/:id/xlsx */
router.post(
  '/chart/:id/xlsx',
  requirePermission('chart:view'),
  validate(exportChartSchema),
  withExportTracking('chart', 'xlsx', async (ctx) => {
    const body = (ctx.request.body || {}) as any
    const r = await exportService.streamChartExport(ctx.params.id as any, 'xlsx', {
      limit: body.limit,
      filename: body.filename,
    })
    setDownloadHeaders(ctx, r)
  }),
)

/** POST /api/export/dashboard/pdf — 画布 PNG 由服务端排版为 PDF */
router.post(
  '/dashboard/pdf',
  requirePermission('dashboard:view'),
  validate(exportDashboardPdfSchema),
  async (ctx) => {
    const { name, image } = ctx.request.body as { name?: string; image: string }
    const base64 = image.slice(image.indexOf(',') + 1)
    const png = Buffer.from(base64, 'base64')
    if (png.length === 0) ctx.throw(400, '图片数据为空')
    const pdf = await buildCanvasPdf({ title: name?.trim() || 'Dashboard', image: png })
    const filename = buildReportPdfFilename(name?.trim() || 'dashboard', new Date())
    ctx.set('Content-Type', 'application/pdf')
    ctx.set(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    )
    ctx.set('Cache-Control', 'no-store')
    ctx.body = pdf
  },
)

export default router
