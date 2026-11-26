/**
 * ============================================================================
 * 告警订阅模块 Routes (P1)
 * ============================================================================
 * 路由挂载于 /api 前缀下:
 *   GET    /api/alert-rules?datasetId=
 *   POST   /api/alert-rules
 *   PUT    /api/alert-rules/:id
 *   DELETE /api/alert-rules/:id
 *   POST   /api/alert-rules/:id/run
 *   GET    /api/alert-events
 *   PUT    /api/alert-events/:id/read
 *   POST   /api/alert-events/read-all
 * ============================================================================
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import {
  listAlertRulesSchema,
  createAlertRuleSchema,
  updateAlertRuleSchema,
  alertRuleIdSchema,
  listAlertEventsSchema,
  markEventsReadSchema,
} from './alert.dto'
import {
  listRules,
  createRule,
  updateRule,
  removeRule,
  runRuleNow,
  listEvents,
  markEventRead,
  markAllEventsRead,
} from './alert.service'

const router = new Router({ prefix: '/api' })

router.get(
  '/alert-rules',
  requirePermission('dataset:view'),
  validate(listAlertRulesSchema),
  async (ctx) => {
    // validatedQuery 保留 digit 转换后的 number；ctx.query 会被 Koa 重新序列化为字符串
    const { datasetId } = (ctx.state.validatedQuery || ctx.query) as { datasetId: number }
    ctx.body = ResponseUtil.success(await listRules(datasetId))
  },
)

router.post(
  '/alert-rules',
  requirePermission('dataset:edit'),
  validate(createAlertRuleSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(await createRule(ctx.request.body as any, userId))
  },
)

router.put(
  '/alert-rules/:id',
  requirePermission('dataset:edit'),
  validate(updateAlertRuleSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await updateRule(Number(ctx.params.id), ctx.request.body as any),
    )
  },
)

router.delete(
  '/alert-rules/:id',
  requirePermission('dataset:edit'),
  validate(alertRuleIdSchema),
  async (ctx) => {
    await removeRule(Number(ctx.params.id))
    ctx.body = ResponseUtil.success(null)
  },
)

router.post(
  '/alert-rules/:id/run',
  requirePermission('dataset:edit'),
  validate(alertRuleIdSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await runRuleNow(Number(ctx.params.id)))
  },
)

router.get(
  '/alert-events',
  requirePermission('dataset:view'),
  validate(listAlertEventsSchema),
  async (ctx) => {
    const r = await listEvents(ctx.state.validatedQuery as any)
    ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
  },
)

router.put('/alert-events/:id/read', requirePermission('dataset:view'), async (ctx) => {
  ctx.body = ResponseUtil.success(await markEventRead(Number(ctx.params.id)))
})

router.post(
  '/alert-events/read-all',
  requirePermission('dataset:view'),
  validate(markEventsReadSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as { datasetId?: number }
    ctx.body = ResponseUtil.success(await markAllEventsRead(body.datasetId))
  },
)

export default router
