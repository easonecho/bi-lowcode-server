/**
 * 用户模块 Routes (分层 + RBAC)
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate, idParamSchema } from '../../middleware/validate'
import { requirePermission } from '../../middleware/role'
import { PERMISSIONS } from '../../constants/permissions'
import {
  listUserSchema,
  createUserSchema,
  updateUserSchema,
  changeRoleSchema,
  resetPasswordSchema,
} from './user.dto'
import { userService } from './user.service'

const router = new Router({ prefix: '/api/users' })

/** GET /api/users (system:user:list) */
router.get('/', requirePermission(PERMISSIONS.USER_LIST), validate(listUserSchema), async (ctx) => {
  const r = await userService.list(ctx.query as any)
  ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
})

router.get(
  '/:id',
  requirePermission(PERMISSIONS.USER_LIST),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await userService.getById(ctx.params.id as any))
  },
)

router.post(
  '/',
  requirePermission(PERMISSIONS.USER_ADD),
  validate(createUserSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await userService.create(ctx.request.body as any, userId),
      '创建成功',
    )
  },
)

router.put(
  '/:id',
  requirePermission(PERMISSIONS.USER_EDIT),
  validate(updateUserSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await userService.update(ctx.params.id as any, ctx.request.body as any),
      '更新成功',
    )
  },
)

router.delete(
  '/:id',
  requirePermission(PERMISSIONS.USER_REMOVE),
  validate(idParamSchema),
  async (ctx) => {
    const { userId } = ctx.state.user as JwtPayload
    await userService.remove(ctx.params.id as any, userId)
    ctx.body = ResponseUtil.success(null, '删除成功')
  },
)

router.patch(
  '/:id/role',
  requirePermission(PERMISSIONS.USER_EDIT),
  validate(changeRoleSchema),
  async (ctx) => {
    const body = ctx.request.body as any
    ctx.body = ResponseUtil.success(
      await userService.changeRole(ctx.params.id as any, body.roleId),
      '角色已更新',
    )
  },
)

/** 管理员重置密码: 只改密码字段, 不影响用户其他信息 */
router.put(
  '/:id/password',
  requirePermission(PERMISSIONS.USER_EDIT),
  validate(resetPasswordSchema),
  async (ctx) => {
    const body = ctx.request.body as any
    const { userId } = ctx.state.user as JwtPayload
    ctx.body = ResponseUtil.success(
      await userService.resetPassword(ctx.params.id as any, body.password, userId),
      '密码已重置',
    )
  },
)

export default router
