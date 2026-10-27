/**
 * 数据血缘模块 Routes (P2-3)
 */
import Router from '@koa/router'
import { z } from 'zod'
import { ResponseUtil } from '../../utils/response'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { lineageService } from './lineage.service'

const router = new Router()

const lineageQuerySchema = z.object({
  query: z.object({
    keyword: z.string().max(100).optional(),
  }),
})

/** GET /api/lineage 数据血缘图 (数据源→数据集→看板) */
router.get(
  '/api/lineage',
  requirePermission('dataset:view'),
  validate(lineageQuerySchema),
  async (ctx) => {
    const { keyword } = ctx.query as { keyword?: string }
    ctx.body = ResponseUtil.success(await lineageService.getLineage({ keyword }))
  },
)

export default router
