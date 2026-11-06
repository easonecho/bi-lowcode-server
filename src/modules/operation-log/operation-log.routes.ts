/**
 * 操作日志模块 Routes
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { validate } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { PERMISSIONS } from '../../constants/permissions'
import { listLogSchema } from './operation-log.dto'
import { list, getModules, getActions, removeAll, removeBatch } from './operation-log.service'

const router = new Router({ prefix: '/api/operation-logs' })

/** GET /api/operation-logs - 分页列表 (管理员) */
router.get('/', requirePermission(PERMISSIONS.LOG_LIST), validate(listLogSchema), async (ctx) => {
  const q = ctx.query as any
  const result = await list({
    page: Number(q.page) || 1,
    pageSize: Number(q.pageSize) || 20,
    module: q.module,
    action: q.action,
    username: q.username,
    status: q.status ? Number(q.status) : undefined,
    startTime: q.startTime,
    endTime: q.endTime,
  })
  ctx.body = ResponseUtil.success(result)
})

/** GET /api/operation-logs/modules - 获取所有模块列表 (筛选下拉) */
router.get('/modules', requirePermission(PERMISSIONS.LOG_LIST), async (ctx) => {
  ctx.body = ResponseUtil.success(await getModules())
})

/** GET /api/operation-logs/actions - 获取所有操作列表 */
router.get('/actions', requirePermission(PERMISSIONS.LOG_LIST), async (ctx) => {
  ctx.body = ResponseUtil.success(await getActions())
})

/** DELETE /api/operation-logs/:id - 删除单条 */
router.delete('/:id', requirePermission(PERMISSIONS.LOG_REMOVE), async (ctx) => {
  await removeBatch([Number(ctx.params.id)])
  ctx.body = ResponseUtil.success(null, '删除成功')
})

/** DELETE /api/operation-logs/batch/delete - 批量删除 */
router.delete('/batch/delete', requirePermission(PERMISSIONS.LOG_REMOVE), async (ctx) => {
  const { ids } = ctx.request.body as { ids: number[] }
  const count = await removeBatch(ids || [])
  ctx.body = ResponseUtil.success({ count }, `批量删除 ${count} 条`)
})

/** DELETE /api/operation-logs/all/clean - 清空全部 */
router.delete('/all/clean', requirePermission(PERMISSIONS.LOG_CLEAN), async (ctx) => {
  const count = await removeAll()
  ctx.body = ResponseUtil.success({ count }, `已清空 ${count} 条日志`)
})

export default router
