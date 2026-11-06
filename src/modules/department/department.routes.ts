/**
 * 部门模块 Routes (管理员接口)
 */
import Router from '@koa/router'
import { ResponseUtil } from '../../utils/response'
import { validate, idParamSchema } from '../../middleware/validate'
import { requireAnyPermission, requirePermission } from '../../middleware/role'
import { PERMISSIONS } from '../../constants/permissions'
import {
  listDepartmentSchema,
  createDepartmentSchema,
  updateDepartmentSchema,
} from './department.dto'
import { departmentService } from './department.service'

const router = new Router({ prefix: '/api/departments' })

/** GET /api/departments 分页列表 (扁平) */
router.get(
  '/',
  requirePermission(PERMISSIONS.DEPT_LIST),
  validate(listDepartmentSchema),
  async (ctx) => {
    const r = await departmentService.list(ctx.query as any)
    ctx.body = ResponseUtil.paginate(r.list, r.total, r.page, r.pageSize)
  },
)

/** GET /api/departments/tree 部门树 (不分页, 仅启用状态) */
router.get(
  '/tree/list',
  requireAnyPermission([
    PERMISSIONS.DEPT_LIST,
    PERMISSIONS.DEPT_ADD,
    PERMISSIONS.DEPT_EDIT,
    PERMISSIONS.USER_ADD,
    PERMISSIONS.USER_EDIT,
  ]),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await departmentService.listTree())
  },
)

/** GET /api/departments/all 全部分页扁平列表 */
router.get(
  '/all/list',
  requireAnyPermission([
    PERMISSIONS.DEPT_LIST,
    PERMISSIONS.DEPT_ADD,
    PERMISSIONS.DEPT_EDIT,
    PERMISSIONS.USER_ADD,
    PERMISSIONS.USER_EDIT,
  ]),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await departmentService.listAll())
  },
)

router.get(
  '/:id',
  requirePermission(PERMISSIONS.DEPT_LIST),
  validate(idParamSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(await departmentService.getById(ctx.params.id as any))
  },
)

router.post(
  '/',
  requirePermission(PERMISSIONS.DEPT_ADD),
  validate(createDepartmentSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await departmentService.create(ctx.request.body as any),
      '创建成功',
    )
  },
)

router.put(
  '/:id',
  requirePermission(PERMISSIONS.DEPT_EDIT),
  validate(updateDepartmentSchema),
  async (ctx) => {
    ctx.body = ResponseUtil.success(
      await departmentService.update(ctx.params.id as any, ctx.request.body as any),
      '更新成功',
    )
  },
)

router.delete(
  '/:id',
  requirePermission(PERMISSIONS.DEPT_REMOVE),
  validate(idParamSchema),
  async (ctx) => {
    await departmentService.remove(ctx.params.id as any)
    ctx.body = ResponseUtil.success(null, '删除成功')
  },
)

export default router
