/**
 * ============================================================================
 * 数据集模块 Routes
 * P2 增强: execute 路由支持参数化查询 (params)
 * P0 增强: 文件数据集 (Excel/CSV 上传 / 替换数据) + 计算字段表达式校验
 * ============================================================================
 */
import Router from '@koa/router'
// @ts-ignore: @koa/multer 没有类型声明 (与 material 模块一致)
import multer from '@koa/multer'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate, idParamSchema } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import {
  listDatasetSchema,
  createDatasetSchema,
  updateDatasetSchema,
  previewDatasetSchema,
  executeDatasetSchema,
  pageDatasetSchema,
  queryDatasetSchema,
  batchDatasetSchema,
  datasetDistinctSchema,
  updateExtractRefreshSchema,
  validateCalcExpressionSchema,
  createRowPermissionSchema,
  updateRowPermissionSchema,
  rowPermissionParamsSchema,
  createColumnPermissionSchema,
  updateColumnPermissionSchema,
  columnPermissionParamsSchema,
} from './dataset.dto'
import { datasetService } from './dataset.service'
import { DEFAULT_QUERY_LIMIT } from './dataset-helpers'
import { rowPermissionService } from './row-permission.service'
import { columnPermissionService } from './column-permission.service'

const router = new Router({ prefix: '/api/datasets' })

// 文件上传 (内存存储, 10MB 限制; service 层再做扩展名/行数校验)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
})

router.get('/', requirePermission('dataset:view'), validate(listDatasetSchema), async (ctx) => {
  const r = await datasetService.list(ctx.query as any)
  ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
})

/** GET /api/datasets/row-permission-options 行级权限选择器数据 (角色/用户/部门) */
router.get('/row-permission-options', requirePermission('dataset:view'), async (ctx) => {
  ctx.body = ResponseUtil.success(await rowPermissionService.getOptions())
})

router.get('/:id', requirePermission('dataset:view'), validate(idParamSchema), async (ctx) => {
  ctx.body = ResponseUtil.success(await datasetService.getById(ctx.params.id as any))
})

router.post(
  '/',
  requirePermission('dataset:create'),
  validate(createDatasetSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await datasetService.create(ctx.request.body as any, userId),
      '创建成功',
    )
  },
)

router.put(
  '/:id',
  requirePermission('dataset:edit'),
  validate(updateDatasetSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await datasetService.update(ctx.params.id as any, ctx.request.body as any),
      '更新成功',
    )
  },
)

router.delete('/:id', requirePermission('dataset:delete'), validate(idParamSchema), async (ctx) => {
  await datasetService.remove(ctx.params.id as any)
  ctx.body = ResponseUtil.success(null, '删除成功')
})

/** POST /api/datasets/preview 预览 SQL (无需已有数据集; 支持 params)
 *  🔑 需要 dataset:edit: 该接口可对任意数据源执行临时 SQL, 仅查看权限不应具备 */
router.post(
  '/preview',
  requirePermission('dataset:edit'),
  validate(previewDatasetSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await datasetService.previewSql(ctx.request.body as any, userId),
    )
  },
)

/** POST /api/datasets/batch-query 批量取数 (看板首屏一次请求多个数据集) */
router.post(
  '/batch-query',
  requirePermission('dataset:view'),
  validate(batchDatasetSchema),
  async (ctx) => {
    const body = ctx.request.body as { items: any[] }
    ctx.body = ResponseUtil.success(await datasetService.batchQuery(body.items))
  },
)

/** POST /api/datasets/:id/distinct 筛选器候选值 (数据源侧 DISTINCT) */
router.post(
  '/:id/distinct',
  requirePermission('dataset:view'),
  validate(datasetDistinctSchema),
  async (ctx) => {
    const body = ctx.request.body as {
      field: string
      limit?: number
      search?: string
      params?: any
    }
    ctx.body = ResponseUtil.success(
      await datasetService.distinctValues(Number(ctx.params.id), body),
    )
  },
)

/** POST /api/datasets/:id/execute 执行已保存数据集的 SQL (支持 params) */
router.post(
  '/:id/execute',
  requirePermission('dataset:view'),
  validate(executeDatasetSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as any
    // 🔑 未显式传 limit 时使用默认 5000，避免把整表拉回内存
    ctx.body = ResponseUtil.success(
      await datasetService.execute(
        ctx.params.id as any,
        body.limit ?? DEFAULT_QUERY_LIMIT,
        body.params,
      ),
    )
  },
)

/** POST /api/datasets/:id/rows 服务端分页取行 (表格组件使用) */
router.post(
  '/:id/rows',
  requirePermission('dataset:view'),
  validate(pageDatasetSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as {
      offset?: number
      limit?: number
      params?: Record<string, any>
      sortBy?: string
      sortOrder?: 'asc' | 'desc'
      filters?: any[]
      withTotal?: boolean
    }
    ctx.body = ResponseUtil.success(
      await datasetService.fetchPage(ctx.params.id as any, {
        offset: body.offset,
        limit: body.limit,
        params: body.params,
        sortBy: body.sortBy,
        sortOrder: body.sortOrder,
        filters: body.filters,
        withTotal: body.withTotal,
      }),
    )
  },
)

/** POST /api/datasets/:id/query 聚合下推查询 (GROUP BY 在数据源侧执行) */
router.post(
  '/:id/query',
  requirePermission('dataset:view'),
  validate(queryDatasetSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as any
    ctx.body = ResponseUtil.success(
      await datasetService.query(ctx.params.id as any, body, body.params),
    )
  },
)

/** ==================== 抽取模式 (P2-1) ==================== */

/** GET /api/datasets/:id/extract 查询抽取状态 */
router.get(
  '/:id/extract',
  requirePermission('dataset:view'),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await datasetService.getExtractInfo(ctx.params.id as any))
  },
)

/** POST /api/datasets/:id/extract 立即抽取 (物化快照) */
router.post(
  '/:id/extract',
  requirePermission('dataset:edit'),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await datasetService.extractDataset(ctx.params.id as any),
      '数据抽取完成',
    )
  },
)

/** PUT /api/datasets/:id/extract/refresh 更新定时刷新配置 */
router.put(
  '/:id/extract/refresh',
  requirePermission('dataset:edit'),
  validate(updateExtractRefreshSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as { enabled: boolean; cron?: string }
    ctx.body = ResponseUtil.success(
      await datasetService.updateExtractRefresh(ctx.params.id as any, body),
      '定时刷新配置已保存',
    )
  },
)

/** DELETE /api/datasets/:id/extract 取消抽取 (删除快照, 恢复实时查询) */
router.delete(
  '/:id/extract',
  requirePermission('dataset:edit'),
  validate(idParamSchema),
  async (ctx) => {
    await datasetService.removeExtract(ctx.params.id as any)
    ctx.body = ResponseUtil.success(null, '已取消抽取')
  },
)

/** ==================== 行级权限 (RLS) ==================== */

/** GET /api/datasets/:id/row-permissions 规则列表 */
router.get(
  '/:id/row-permissions',
  requirePermission('dataset:view'),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await rowPermissionService.list(ctx.params.id as any))
  },
)

/** POST /api/datasets/:id/row-permissions 新增规则 */
router.post(
  '/:id/row-permissions',
  requirePermission('dataset:edit'),
  validate(createRowPermissionSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await rowPermissionService.create(ctx.params.id as any, ctx.request.body as any),
      '规则已创建',
    )
  },
)

/** PUT /api/datasets/:id/row-permissions/:ruleId 更新规则 */
router.put(
  '/:id/row-permissions/:ruleId',
  requirePermission('dataset:edit'),
  validate(updateRowPermissionSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await rowPermissionService.update(
        ctx.params.id as any,
        ctx.params.ruleId as any,
        ctx.request.body as any,
      ),
      '规则已更新',
    )
  },
)

/** DELETE /api/datasets/:id/row-permissions/:ruleId 删除规则 */
router.delete(
  '/:id/row-permissions/:ruleId',
  requirePermission('dataset:edit'),
  validate(rowPermissionParamsSchema),
  async (ctx) => {
    await rowPermissionService.remove(ctx.params.id as any, ctx.params.ruleId as any)
    ctx.body = ResponseUtil.success(null, '规则已删除')
  },
)

/** ==================== 列级权限 (字段隐藏) ==================== */

/** GET /api/datasets/:id/column-permissions 规则列表 */
router.get(
  '/:id/column-permissions',
  requirePermission('dataset:view'),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await columnPermissionService.list(ctx.params.id as any))
  },
)

/** POST /api/datasets/:id/column-permissions 新增规则 */
router.post(
  '/:id/column-permissions',
  requirePermission('dataset:edit'),
  validate(createColumnPermissionSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await columnPermissionService.create(ctx.params.id as any, ctx.request.body as any),
      '规则已创建',
    )
  },
)

/** PUT /api/datasets/:id/column-permissions/:ruleId 更新规则 */
router.put(
  '/:id/column-permissions/:ruleId',
  requirePermission('dataset:edit'),
  validate(updateColumnPermissionSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await columnPermissionService.update(
        ctx.params.id as any,
        ctx.params.ruleId as any,
        ctx.request.body as any,
      ),
      '规则已更新',
    )
  },
)

/** DELETE /api/datasets/:id/column-permissions/:ruleId 删除规则 */
router.delete(
  '/:id/column-permissions/:ruleId',
  requirePermission('dataset:edit'),
  validate(columnPermissionParamsSchema),
  async (ctx) => {
    await columnPermissionService.remove(ctx.params.id as any, ctx.params.ruleId as any)
    ctx.body = ResponseUtil.success(null, '规则已删除')
  },
)

/** POST /api/datasets/upload 上传 Excel/CSV 创建文件数据集 (multipart/form-data) */
router.post('/upload', requirePermission('dataset:create'), upload.single('file'), async (ctx) => {
  const { userId } = ctx.state.user as JwtPayload
  const body = (ctx.request.body || {}) as { name?: string; description?: string }
  ctx.body = ResponseUtil.success(
    await datasetService.uploadFile(ctx.file as any, body, userId),
    '上传成功',
  )
})

/** PUT /api/datasets/:id/data 替换文件数据集的数据文件 (multipart/form-data) */
router.put(
  '/:id/data',
  requirePermission('dataset:edit'),
  validate(idParamSchema),
  upload.single('file'),
  async (ctx) => {
    if (!ctx.file) {
      ctx.status = 400
      ctx.body = ResponseUtil.error('未上传文件', 400)
      return
    }
    ctx.body = ResponseUtil.success(
      await datasetService.replaceFileData(ctx.params.id as any, ctx.file as any),
      '数据文件已替换',
    )
  },
)

/** POST /api/datasets/validate-expression 校验计算字段表达式 */
router.post(
  '/validate-expression',
  requirePermission('dataset:view'),
  validate(validateCalcExpressionSchema),
  async (ctx) => {
    const body = (ctx.request.body || {}) as { expression: string; fields?: string[] }
    ctx.body = ResponseUtil.success(
      datasetService.validateCalcExpression(body.expression, body.fields),
    )
  },
)

export default router
