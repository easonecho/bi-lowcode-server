/**
 * ============================================================================
 * 定时报表订阅模块 Routes
 * ============================================================================
 * 路由挂载于 /api 前缀下:
 *   GET    /api/report-subscriptions?dashboardId=
 *   POST   /api/report-subscriptions
 *   PUT    /api/report-subscriptions/:id
 *   DELETE /api/report-subscriptions/:id
 *   POST   /api/report-subscriptions/:id/run
 *   GET    /api/report-deliveries
 *   GET    /api/report-deliveries/:id
 *   PUT    /api/report-deliveries/:id/read
 * ============================================================================
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import {
  listSubscriptionsSchema,
  createSubscriptionSchema,
  updateSubscriptionSchema,
  subscriptionIdSchema,
  listDeliveriesSchema,
  deliveryIdSchema,
} from './report.dto'
import {
  listSubscriptions,
  createSubscription,
  updateSubscription,
  removeSubscription,
  runSubscriptionNow,
  listDeliveries,
  getDelivery,
  markDeliveryRead,
} from './report.service'

const router = new Router({ prefix: '/api' })

router.get(
  '/report-subscriptions',
  requirePermission('dashboard:view'),
  validate(listSubscriptionsSchema),
  async (ctx) => {
    const query = (ctx.state.validatedQuery || ctx.query) as { dashboardId: number }
    ctx.body = ResponseUtil.success(await listSubscriptions(Number(query.dashboardId)))
  },
)

router.post(
  '/report-subscriptions',
  requirePermission('dashboard:edit'),
  validate(createSubscriptionSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await createSubscription(ctx.request.body as any, userId),
      '订阅已创建',
    )
  },
)

router.put(
  '/report-subscriptions/:id',
  requirePermission('dashboard:edit'),
  validate(updateSubscriptionSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await updateSubscription(Number(ctx.params.id), ctx.request.body as any),
      '订阅已更新',
    )
  },
)

router.delete(
  '/report-subscriptions/:id',
  requirePermission('dashboard:edit'),
  validate(subscriptionIdSchema),
  async (ctx) => {
    await removeSubscription(Number(ctx.params.id))
    ctx.body = ResponseUtil.success(null, '订阅已删除')
  },
)

router.post(
  '/report-subscriptions/:id/run',
  requirePermission('dashboard:edit'),
  validate(subscriptionIdSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await runSubscriptionNow(Number(ctx.params.id)))
  },
)

router.get(
  '/report-deliveries',
  requirePermission('dashboard:view'),
  validate(listDeliveriesSchema),
  async (ctx) => {
    const r = await listDeliveries((ctx.state.validatedQuery || ctx.query) as any)
    ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
  },
)

router.get(
  '/report-deliveries/:id',
  requirePermission('dashboard:view'),
  validate(deliveryIdSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await getDelivery(Number(ctx.params.id)))
  },
)

router.put(
  '/report-deliveries/:id/read',
  requirePermission('dashboard:view'),
  validate(deliveryIdSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await markDeliveryRead(Number(ctx.params.id)))
  },
)

export default router
