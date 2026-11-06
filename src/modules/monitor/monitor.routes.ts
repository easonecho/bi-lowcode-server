/**
 * 系统监控模块 Routes (P2-4)
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { requirePermission } from '../../middleware/role'
import { PERMISSIONS } from '../../constants/permissions'
import { monitorService } from './monitor.service'
import { validate, idParamSchema } from '../../middleware/validate'

const router = new Router({ prefix: '/api/monitor' })

/** GET /api/monitor/stats - 系统统计概览 */
router.get('/stats', requirePermission(PERMISSIONS.MONITOR_VIEW), async (ctx) => {
  ctx.body = ResponseUtil.success(await monitorService.getSystemStats())
})

/** GET /api/monitor/online - 在线用户列表 */
router.get('/online', requirePermission(PERMISSIONS.MONITOR_VIEW), async (ctx) => {
  ctx.body = ResponseUtil.success(await monitorService.listOnlineUsers())
})

/** GET /api/monitor/memory - 进程内存信息 */
router.get('/memory', requirePermission(PERMISSIONS.MONITOR_VIEW), async (ctx) => {
  ctx.body = ResponseUtil.success(monitorService.getProcessMemory())
})

/** GET /api/monitor/metrics - 运行指标摘要 (请求量/耗时/登录失败/导出失败/调度失败) */
router.get('/metrics', requirePermission(PERMISSIONS.MONITOR_VIEW), async (ctx) => {
  ctx.body = ResponseUtil.success(monitorService.getRuntimeMetrics())
})

/** DELETE /api/monitor/online/:userId - 强制踢人 */
router.delete(
  '/online/:userId',
  requirePermission(PERMISSIONS.MONITOR_KICK),
  validate(idParamSchema),
  async (ctx) => {
    const ok = await monitorService.forceLogout(Number(ctx.params.userId))
    ctx.body = ResponseUtil.success({ kicked: ok }, ok ? '踢出成功' : '用户不在线')
  },
)

export default router
