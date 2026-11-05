/**
 * 用户模块 Service 单测
 * 重点覆盖管理员重置密码: 密码必须哈希落库、响应不得带出 password、目标用户校验。
 * Prisma 全部 mock，不依赖真实数据库。
 */
import bcrypt from 'bcryptjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const findFirst = vi.fn()
const update = vi.fn()
const userRoleUpsert = vi.fn()
const userRoleDeleteMany = vi.fn()

interface TxMock {
  user: { update: (...args: unknown[]) => unknown }
  userRole: {
    deleteMany: (...args: unknown[]) => unknown
    upsert: (...args: unknown[]) => unknown
  }
}

const transaction = vi.fn((fn: (tx: TxMock) => Promise<unknown>) =>
  fn({
    user: { update: (...args: unknown[]) => update(...args) },
    userRole: {
      deleteMany: (...args: unknown[]) => userRoleDeleteMany(...args),
      upsert: (...args: unknown[]) => userRoleUpsert(...args),
    },
  }),
)

vi.mock('../src/config/prisma', () => ({
  prisma: {
    $transaction: (fn: (tx: TxMock) => Promise<unknown>) => transaction(fn),
    user: {
      findFirst: (...args: unknown[]) => findFirst(...args),
      update: (...args: unknown[]) => update(...args),
      count: vi.fn().mockResolvedValue(0),
    },
    tenant: {
      // 多租户: 创建用户前校验 maxUsers 配额
      findUnique: vi.fn().mockResolvedValue({
        id: 1,
        code: 'default',
        name: '默认租户',
        status: 1,
        deleted: false,
        expiredAt: null,
        maxUsers: null,
      }),
    },
    role: {
      // 多租户: 角色变更前校验角色属于当前租户
      findFirst: vi.fn().mockResolvedValue({ id: 1 }),
    },
    userRole: {
      upsert: (...args: unknown[]) => userRoleUpsert(...args),
    },
  },
}))

const { userService, resetPassword } = await import('../src/modules/user/user.service')
const { ErrorCode } = await import('../src/constants/error-code')
const { runWithContext } = await import('../src/utils/request-context')
const { datasetQueryCache, setDatasetCache } = await import('../src/utils/cache')

const baseUser = { id: 7, username: 'zhangsan', password: 'old-hash', deleted: false, tenantId: 1 }
const tenantCtx = { tenantId: 1, userId: 1, roleId: 1, dsType: 'all' }

describe('userService.resetPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findFirst.mockResolvedValue(baseUser)
    update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...baseUser, ...data }),
    )
  })

  it('新密码哈希后落库，可用原密码校验通过，且响应不带出 password', async () => {
    const result = await runWithContext(tenantCtx, () => resetPassword(7, 'newPass123', 1))
    const payload = update.mock.calls[0][0] as { where: unknown; data: Record<string, unknown> }

    expect(payload.where).toEqual({ id: 7 })
    expect(payload.data.password).not.toBe('newPass123')
    expect(await bcrypt.compare('newPass123', String(payload.data.password))).toBe(true)
    expect(result).not.toHaveProperty('password')
  })

  it('目标用户不存在时抛出 USER_NOT_FOUND，且不写库', async () => {
    findFirst.mockResolvedValue(null)
    await expect(
      runWithContext(tenantCtx, () => resetPassword(999, 'newPass123', 1)),
    ).rejects.toMatchObject({
      code: ErrorCode.USER_NOT_FOUND,
      statusCode: 404,
    })
    expect(update).not.toHaveBeenCalled()
  })

  it('已软删除的用户同样视为不存在', async () => {
    findFirst.mockResolvedValue({ ...baseUser, deleted: true })
    await expect(
      runWithContext(tenantCtx, () => resetPassword(7, 'newPass123', 1)),
    ).rejects.toMatchObject({
      code: ErrorCode.USER_NOT_FOUND,
    })
    expect(update).not.toHaveBeenCalled()
  })

  it('service 对象导出 resetPassword', () => {
    expect(typeof userService.resetPassword).toBe('function')
  })
})

describe('userService.changeRole', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findFirst.mockResolvedValue(baseUser)
    update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...baseUser, ...data }),
    )
    userRoleUpsert.mockResolvedValue({})
    userRoleDeleteMany.mockResolvedValue({ count: 1 })
  })

  it('角色变更后清理该用户的数据集结果缓存', async () => {
    const cacheKey = 'ds:1:10:100:u7:r2'
    setDatasetCache(cacheKey, { columns: ['id'], rows: [{ id: 1 }], rowCount: 1 }, 60_000)

    await runWithContext(tenantCtx, () => userService.changeRole(7, 3))

    expect(datasetQueryCache.get(cacheKey)).toBeUndefined()
    expect(userRoleUpsert).toHaveBeenCalled()
  })

  it('先移除旧 UserRole 再写入新角色, 避免旧角色继续生效', async () => {
    await runWithContext(tenantCtx, () => userService.changeRole(7, 3))

    expect(userRoleDeleteMany).toHaveBeenCalledWith({
      where: { userId: 7, roleId: { not: 3 } },
    })
    expect(userRoleUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_roleId: { userId: 7, roleId: 3 } },
      }),
    )
  })

  it('编辑用户时变更角色同样清理旧 UserRole', async () => {
    await runWithContext(tenantCtx, () =>
      userService.update(7, { nickname: '新昵称', roleId: 3 }),
    )

    expect(userRoleDeleteMany).toHaveBeenCalledWith({
      where: { userId: 7, roleId: { not: 3 } },
    })
    expect(userRoleUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_roleId: { userId: 7, roleId: 3 } },
      }),
    )
  })
})
