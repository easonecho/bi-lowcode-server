/**
 * 多租户模块单测
 * 覆盖: 租户可用性判定、缓存、租户创建初始化内置角色、停用租户拒绝登录解析。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tenantFindUnique = vi.fn()
const tenantCreate = vi.fn()
const tenantUpdate = vi.fn()
const roleCreateMany = vi.fn()
const roleFindFirst = vi.fn().mockResolvedValue({ id: 10 })
const menuFindMany = vi.fn().mockResolvedValue([])
const menuCreate = vi.fn()
const roleMenuCreateMany = vi.fn()
const userCount = vi.fn()

vi.mock('../src/config/prisma', () => ({
  prisma: {
    tenant: {
      findUnique: (...args: unknown[]) => tenantFindUnique(...args),
      create: (...args: unknown[]) => tenantCreate(...args),
      update: (...args: unknown[]) => tenantUpdate(...args),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    role: {
      createMany: (...args: unknown[]) => roleCreateMany(...args),
    },
    user: {
      count: (...args: unknown[]) => userCount(...args),
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        tenant: { create: (...args: unknown[]) => tenantCreate(...args) },
        role: {
          createMany: (...args: unknown[]) => roleCreateMany(...args),
          findFirst: (...args: unknown[]) => roleFindFirst(...args),
        },
        menu: {
          findMany: (...args: unknown[]) => menuFindMany(...args),
          create: (...args: unknown[]) => menuCreate(...args),
        },
        roleMenu: {
          createMany: (...args: unknown[]) => roleMenuCreateMany(...args),
        },
      }),
  },
}))

const { isTenantActive, getTenantInfo, resetTenantCacheForTest } = await import(
  '../src/utils/tenant-cache'
)
const { tenantService, BUILTIN_TENANT_ROLES } = await import('../src/modules/tenant/tenant.service')
const { ErrorCode } = await import('../src/constants/error-code')

const activeTenant = {
  id: 1,
  code: 'default',
  name: '默认租户',
  status: 1,
  deleted: false,
  expiredAt: null,
  maxUsers: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  menuFindMany.mockResolvedValue([])
  menuCreate.mockReset()
  roleMenuCreateMany.mockReset()
  roleFindFirst.mockResolvedValue({ id: 10 })
  resetTenantCacheForTest()
})

describe('isTenantActive', () => {
  it('正常租户可用', () => {
    expect(isTenantActive(activeTenant)).toBe(true)
  })

  it('不存在/已删除/停用/过期均不可用', () => {
    expect(isTenantActive(null)).toBe(false)
    expect(isTenantActive({ ...activeTenant, deleted: true })).toBe(false)
    expect(isTenantActive({ ...activeTenant, status: 0 })).toBe(false)
    expect(
      isTenantActive({ ...activeTenant, expiredAt: new Date(Date.now() - 60_000) }),
    ).toBe(false)
  })

  it('到期时间在未来时仍可用', () => {
    expect(
      isTenantActive({ ...activeTenant, expiredAt: new Date(Date.now() + 60_000) }),
    ).toBe(true)
  })
})

describe('tenant cache', () => {
  it('缓存命中后不重复查询数据库', async () => {
    tenantFindUnique.mockResolvedValue(activeTenant)
    await getTenantInfo(1)
    await getTenantInfo(1)
    expect(tenantFindUnique).toHaveBeenCalledTimes(1)
  })

  it('租户不存在时返回 null', async () => {
    tenantFindUnique.mockResolvedValue(null)
    await expect(getTenantInfo(99)).resolves.toBeNull()
  })
})

describe('tenantService.create', () => {
  it('创建租户时在同一事务初始化 ADMIN/USER/VIEWER 三个内置角色', async () => {
    tenantFindUnique.mockResolvedValue(null)
    tenantCreate.mockResolvedValue({
      id: 2,
      code: 'acme',
      name: 'Acme',
      status: 1,
      contact: null,
      expiredAt: null,
      maxUsers: null,
      remark: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const result = await tenantService.create({ code: 'acme', name: 'Acme' })

    expect(result.id).toBe(2)
    expect(roleCreateMany).toHaveBeenCalledTimes(1)
    const data = roleCreateMany.mock.calls[0][0].data
    expect(data.map((r: { code: string }) => r.code)).toEqual(
      BUILTIN_TENANT_ROLES.map((r) => r.code),
    )
    expect(data.every((r: { tenantId: number }) => r.tenantId === 2)).toBe(true)
  })

  it('创建租户时复制平台菜单树并授权给新租户 ADMIN', async () => {
    tenantFindUnique.mockResolvedValue(null)
    tenantCreate.mockResolvedValue({
      id: 2,
      code: 'acme',
      name: 'Acme',
      status: 1,
      contact: null,
      expiredAt: null,
      maxUsers: null,
      remark: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    menuFindMany.mockResolvedValue([
      { id: 1, parentId: 0, name: '工作台' },
      { id: 2, parentId: 1, name: '看板管理' },
    ])
    menuCreate
      .mockResolvedValueOnce({ id: 101 })
      .mockResolvedValueOnce({ id: 102 })

    await tenantService.create({ code: 'acme', name: 'Acme' })

    expect(menuCreate).toHaveBeenCalledTimes(2)
    // 子菜单应映射到复制后的父菜单 ID
    expect(menuCreate.mock.calls[1][0].data.parentId).toBe(101)
    expect(roleMenuCreateMany).toHaveBeenCalledTimes(1)
    expect(roleMenuCreateMany.mock.calls[0][0].data).toEqual([
      { roleId: 10, menuId: 101 },
      { roleId: 10, menuId: 102 },
    ])
  })

  it('租户编码已存在时拒绝创建', async () => {
    tenantFindUnique.mockResolvedValue(activeTenant)
    await expect(tenantService.create({ code: 'default', name: '重复' })).rejects.toMatchObject({
      code: ErrorCode.TENANT_CODE_EXISTS,
    })
  })
})

describe('tenantService.assertCanAddUser', () => {
  it('未配置 maxUsers 时不限制用户数', async () => {
    tenantFindUnique.mockResolvedValue(activeTenant)
    await expect(tenantService.assertCanAddUser(1)).resolves.toBeUndefined()
    expect(userCount).not.toHaveBeenCalled()
  })

  it('达到 maxUsers 上限时拒绝新增用户', async () => {
    tenantFindUnique.mockResolvedValue({ ...activeTenant, maxUsers: 2 })
    userCount.mockResolvedValue(2)
    await expect(tenantService.assertCanAddUser(1)).rejects.toMatchObject({
      code: ErrorCode.TENANT_USER_LIMIT,
    })
  })

  it('未达上限时允许新增用户', async () => {
    tenantFindUnique.mockResolvedValue({ ...activeTenant, maxUsers: 5 })
    userCount.mockResolvedValue(3)
    await expect(tenantService.assertCanAddUser(1)).resolves.toBeUndefined()
  })
})

describe('tenantService.resolveActiveTenantByCode', () => {
  it('停用租户不能用于登录', async () => {
    tenantFindUnique.mockResolvedValue({ ...activeTenant, status: 0 })
    await expect(tenantService.resolveActiveTenantByCode('default')).rejects.toMatchObject({
      code: ErrorCode.TENANT_DISABLED,
    })
  })

  it('租户不存在时返回租户不存在错误', async () => {
    tenantFindUnique.mockResolvedValue(null)
    await expect(tenantService.resolveActiveTenantByCode('missing')).rejects.toMatchObject({
      code: ErrorCode.TENANT_NOT_FOUND,
    })
  })
})
