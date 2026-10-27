/**
 * ============================================================================
 * 看板版本管理 Routes
 * ============================================================================
 *   GET    /api/dashboards/:id/versions          版本列表 (分页)
 *   GET    /api/dashboards/:id/versions/:versionId  版本详情 (含快照)
 *   POST   /api/dashboards/:id/versions          手动保存当前配置为版本
 *   POST   /api/dashboards/:id/versions/:versionId/restore  恢复版本
 *   DELETE /api/dashboards/:id/versions/:versionId  删除版本
 * ============================================================================
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { listVersionsSchema, createVersionSchema, versionIdSchema } from './dashboard-version.dto'
import {
  listVersions,
  getVersion,
  createVersion,
  restoreVersion,
  removeVersion,
} from './dashboard-version.service'

const router = new Router({ prefix: '/api/dashboards' })

router.get(
  '/:id/versions',
  requirePermission('dashboard:view'),
  validate(listVersionsSchema),
  async (ctx) => {
    const r = await listVersions(
      Number(ctx.params.id),
      (ctx.state.validatedQuery || ctx.query) as any,
    )
    ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
  },
)

router.get(
  '/:id/versions/:versionId',
  requirePermission('dashboard:view'),
  validate(versionIdSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await getVersion(Number(ctx.params.id), Number(ctx.params.versionId)),
    )
  },
)

router.post(
  '/:id/versions',
  requirePermission('dashboard:edit'),
  validate(createVersionSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await createVersion(Number(ctx.params.id), ctx.request.body as any, userId),
      '版本已保存',
    )
  },
)

router.post(
  '/:id/versions/:versionId/restore',
  requirePermission('dashboard:edit'),
  validate(versionIdSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await restoreVersion(Number(ctx.params.id), Number(ctx.params.versionId), userId),
      '版本已恢复',
    )
  },
)

router.delete(
  '/:id/versions/:versionId',
  requirePermission('dashboard:edit'),
  validate(versionIdSchema),
  async (ctx) => {
    await removeVersion(Number(ctx.params.id), Number(ctx.params.versionId))
    ctx.body = ResponseUtil.success(null, '版本已删除')
  },
)

export default router
