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
    /** 聚焦数据集 (数据集页入口) */
    datasetId: z.coerce.number().int().positive().optional(),
    /** 聚焦看板 (看板页入口) */
    dashboardId: z.coerce.number().int().positive().optional(),
  }),
})

/** GET /api/lineage 数据血缘图 (数据源→数据集→看板; 支持按数据集/看板聚焦) */
router.get(
  '/api/lineage',
  requirePermission('dataset:view'),
  validate(lineageQuerySchema),
  async (ctx) => {
    const { keyword, datasetId, dashboardId } = ctx.query as {
      keyword?: string
      datasetId?: number
      dashboardId?: number
    }
    ctx.body = ResponseUtil.success(
      await lineageService.getLineage({ keyword, datasetId, dashboardId }),
    )
  },
)

export default router
