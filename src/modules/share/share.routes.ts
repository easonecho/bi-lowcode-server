/**
 * 看板分享模块 Routes
 * - 已登录用户: 管理分享配置 (GET/POST/DELETE /api/dashboards/:id/share)
 * - 公开访问: GET/POST /api/public/dashboards/:token (无需登录)
 */
import Router from '@koa/router'
import type { Context, Next } from 'koa'
import { ResponseUtil } from '../../utils/response'
import { validate, idParamSchema } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { shareRateLimit, sharePasswordRateLimit } from '../../middleware/rate-limit'
import { getClientIp } from '../../utils/ip'
import logger from '../../utils/logger'
import { ErrorCode } from '../../constants/error-code'
import {
  createShareSchema,
  publicDatasetExecuteSchema,
  publicDatasetPageSchema,
  publicDatasetDistinctSchema,
  publicDatasetQuerySchema,
  publicShareSchema,
  verifyShareSchema,
} from './share.dto'
import { shareService } from './share.service'

/** 公开分享响应禁止缓存: 防止密码保护的看板内容被代理/CDN 缓存 */
const publicNoStore = async (ctx: Context, next: Next): Promise<void> => {
  ctx.set('Cache-Control', 'no-store')
  await next()
}

/** 分享密码校验失败审计 (不记录密码本身, 仅记录 token 前缀与来源 IP) */
function logPasswordFailure(ctx: any, err: unknown): void {
  if ((err as { code?: number })?.code === ErrorCode.DASHBOARD_SHARE_PASSWORD_INVALID) {
    logger.warn(
      {
        module: 'share',
        action: 'password',
        token: String(ctx.params.token || '').slice(0, 12),
        ip: getClientIp(ctx),
      },
      '分享密码校验失败',
    )
  }
}

const router = new Router()

// ========== 已登录: 看板分享配置管理 ==========

router.get(
  '/api/dashboards/:id/share',
  requirePermission('dashboard:view'),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await shareService.getShareConfig(ctx.params.id as any))
  },
)

router.post(
  '/api/dashboards/:id/share',
  requirePermission('dashboard:edit'),
  validate(createShareSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await shareService.createShare(ctx.params.id as any, ctx.request.body as any),
      '分享链接已生成',
    )
  },
)

router.delete(
  '/api/dashboards/:id/share',
  requirePermission('dashboard:edit'),
  validate(idParamSchema),
  async (ctx) => {
    await shareService.revokeShare(ctx.params.id as any)
    ctx.body = ResponseUtil.success(null, '已取消分享')
  },
)

// ========== 公开访问 (无需登录) ==========

router.get(
  '/api/public/dashboards/:token',
  publicNoStore,
  shareRateLimit,
  validate(publicShareSchema),
  async (ctx) => {
    try {
      ctx.body = ResponseUtil.success(
        await shareService.getPublicDashboard(ctx.params.token as string),
      )
    } catch (e: any) {
      if (e?.statusCode === 400 && e?.code === 50005) {
        ctx.status = 200
        ctx.body = { code: 0, message: 'success', data: { passwordRequired: true } }
        return
      }
      throw e
    }
  },
)

router.post(
  '/api/public/dashboards/:token',
  publicNoStore,
  sharePasswordRateLimit,
  validate(verifyShareSchema),
  async (ctx) => {
    const body = ctx.request.body as { password?: string }
    try {
      ctx.body = ResponseUtil.success(
        await shareService.getPublicDashboard(ctx.params.token as string, body?.password),
      )
    } catch (e) {
      logPasswordFailure(ctx, e)
      throw e
    }
  },
)

/** 公开数据集取数 (分享页/嵌入页图表渲染, 匿名) */
router.post(
  '/api/public/dashboards/:token/datasets/:datasetId/execute',
  publicNoStore,
  shareRateLimit,
  validate(publicDatasetExecuteSchema),
  async (ctx) => {
    const body = ctx.request.body as { password?: string; limit?: number }
    try {
      ctx.body = ResponseUtil.success(
        await shareService.executePublicDataset(
          ctx.params.token as string,
          Number(ctx.params.datasetId),
          { password: body?.password, limit: body?.limit },
        ),
      )
    } catch (e) {
      logPasswordFailure(ctx, e)
      throw e
    }
  },
)

/** 公开数据集服务端分页 (分享页/嵌入页表格使用, 匿名) */
router.post(
  '/api/public/dashboards/:token/datasets/:datasetId/rows',
  publicNoStore,
  shareRateLimit,
  validate(publicDatasetPageSchema),
  async (ctx) => {
    const body = ctx.request.body as {
      password?: string
      offset?: number
      limit?: number
      params?: Record<string, any>
      sortBy?: string
      sortOrder?: 'asc' | 'desc'
      filters?: any[]
      withTotal?: boolean
    }
    try {
      ctx.body = ResponseUtil.success(
        await shareService.pagePublicDataset(
          ctx.params.token as string,
          Number(ctx.params.datasetId),
          {
            password: body?.password,
            offset: body?.offset,
            limit: body?.limit,
            params: body?.params,
            sortBy: body?.sortBy,
            sortOrder: body?.sortOrder,
            filters: body?.filters,
            withTotal: body?.withTotal,
          },
        ),
      )
    } catch (e) {
      logPasswordFailure(ctx, e)
      throw e
    }
  },
)

/** 公开数据集筛选候选值 (分享页/嵌入页筛选器使用, 匿名) */
router.post(
  '/api/public/dashboards/:token/datasets/:datasetId/distinct',
  publicNoStore,
  shareRateLimit,
  validate(publicDatasetDistinctSchema),
  async (ctx) => {
    const body = ctx.request.body as {
      password?: string
      field: string
      limit?: number
      search?: string
      params?: Record<string, any>
    }
    try {
      ctx.body = ResponseUtil.success(
        await shareService.distinctPublicDataset(
          ctx.params.token as string,
          Number(ctx.params.datasetId),
          body,
        ),
      )
    } catch (e) {
      logPasswordFailure(ctx, e)
      throw e
    }
  },
)

/** 公开数据集聚合查询 (分享页/嵌入页图表渲染, 匿名) */
router.post(
  '/api/public/dashboards/:token/datasets/:datasetId/query',
  publicNoStore,
  sharePasswordRateLimit,
  validate(publicDatasetQuerySchema),
  async (ctx) => {
    const body = ctx.request.body as { password?: string } & Record<string, unknown>
    const { password, ...spec } = body
    try {
      ctx.body = ResponseUtil.success(
        await shareService.queryPublicDataset(
          ctx.params.token as string,
          Number(ctx.params.datasetId),
          { password, spec: spec as any },
        ),
      )
    } catch (e) {
      logPasswordFailure(ctx, e)
      throw e
    }
  },
)

export default router
