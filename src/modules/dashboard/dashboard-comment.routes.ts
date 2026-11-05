/**
 * ============================================================================
 * 看板协作评论 Routes
 * ============================================================================
 *   GET    /api/dashboards/:id/comments              评论列表 (分页)
 *   POST   /api/dashboards/:id/comments              发表评论
 *   PUT    /api/dashboards/:id/comments/:commentId   编辑内容 / 标记已解决
 *   DELETE /api/dashboards/:id/comments/:commentId   删除评论 (逻辑删除)
 * ============================================================================
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import {
  listDashboardCommentSchema,
  createDashboardCommentSchema,
  updateDashboardCommentSchema,
  dashboardCommentIdSchema,
} from './dashboard-comment.dto'
import { dashboardCommentService } from './dashboard-comment.service'

const router = new Router({ prefix: '/api/dashboards' })

router.get(
  '/:id/comments',
  requirePermission('dashboard:view'),
  validate(listDashboardCommentSchema),
  async (ctx) => {
    const r = await dashboardCommentService.list(
      Number(ctx.params.id),
      (ctx.state.validatedQuery || ctx.query) as any,
    )
    ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
  },
)

router.post(
  '/:id/comments',
  requirePermission('dashboard:view'),
  validate(createDashboardCommentSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await dashboardCommentService.create(Number(ctx.params.id), ctx.request.body as any, userId),
      '评论成功',
    )
  },
)

router.put(
  '/:id/comments/:commentId',
  requirePermission('dashboard:view'),
  validate(updateDashboardCommentSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await dashboardCommentService.update(
        Number(ctx.params.id),
        Number(ctx.params.commentId),
        ctx.request.body as any,
        userId,
      ),
      '更新成功',
    )
  },
)

router.delete(
  '/:id/comments/:commentId',
  requirePermission('dashboard:view'),
  validate(dashboardCommentIdSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    await dashboardCommentService.remove(
      Number(ctx.params.id),
      Number(ctx.params.commentId),
      userId,
    )
    ctx.body = ResponseUtil.success(null, '删除成功')
  },
)

export default router
