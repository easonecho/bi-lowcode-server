/**
 * 使用分析 Routes
 *   GET /api/usage/overview?days=30  使用分析概览
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { usageOverviewSchema } from './usage.dto'
import { getUsageOverview } from './usage.service'

const router = new Router({ prefix: '/api/usage' })

router.get(
  '/overview',
  requirePermission('system:usage:view'),
  validate(usageOverviewSchema),
  async (ctx) => {
    const { days } = (ctx.state.validatedQuery || ctx.query) as { days: number }
    ctx.body = ResponseUtil.success(await getUsageOverview(days))
  },
)

export default router
