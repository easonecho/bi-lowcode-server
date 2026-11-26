/**
 * 租户模块 Routes
 * - 管理员: 租户列表/详情/创建/更新
 * - 登录用户: 查询当前租户信息
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { validate, idParamSchema } from '../../middleware/validate'
import { requirePlatformAdmin } from '../../middleware/role'
import { listTenantSchema, createTenantSchema, updateTenantSchema } from './tenant.dto'
import { tenantService } from './tenant.service'

const router = new Router({ prefix: '/api/tenants' })

/** GET /api/tenants/current - 当前登录租户 */
router.get('/current', async (ctx) => {
  ctx.body = ResponseUtil.success(await tenantService.getCurrent())
})

/** GET /api/tenants - 租户分页列表 (管理员) */
router.get('/', requirePlatformAdmin, validate(listTenantSchema), async (ctx) => {
  // validatedQuery 保留 digit 转换后的 number；ctx.query 会被 Koa 重新序列化为字符串
  const query = (ctx.state.validatedQuery || ctx.query) as {
    page?: number
    pageSize?: number
    keyword?: string
    status?: number
  }
  const r = await tenantService.list(query)
  ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
})

/** GET /api/tenants/:id - 租户详情 (管理员) */
router.get('/:id', requirePlatformAdmin, validate(idParamSchema), async (ctx) => {
  ctx.body = ResponseUtil.success(await tenantService.getById(Number(ctx.params.id)))
})

/** POST /api/tenants - 创建租户并初始化内置角色 (管理员) */
router.post('/', requirePlatformAdmin, validate(createTenantSchema), async (ctx) => {
  ctx.body = ResponseUtil.success(await tenantService.create(ctx.request.body as any), '创建成功')
})

/** PUT /api/tenants/:id - 更新租户资料/状态 (管理员) */
router.put('/:id', requirePlatformAdmin, validate(updateTenantSchema), async (ctx) => {
  ctx.body = ResponseUtil.success(
    await tenantService.update(Number(ctx.params.id), ctx.request.body as any),
    '更新成功',
  )
})

export default router
