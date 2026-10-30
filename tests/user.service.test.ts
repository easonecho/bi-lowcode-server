/**
 * 用户模块 Service 单测
 * 重点覆盖管理员重置密码: 密码必须哈希落库、响应不得带出 password、目标用户校验。
 * Prisma 全部 mock，不依赖真实数据库。
 */
import bcrypt from 'bcryptjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const findUnique = vi.fn()
const update = vi.fn()

vi.mock('../src/config/prisma', () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => findUnique(...args),
      update: (...args: unknown[]) => update(...args),
    },
  },
}))

const { userService, resetPassword } = await import('../src/modules/user/user.service')
const { ErrorCode } = await import('../src/constants/error-code')

const baseUser = { id: 7, username: 'zhangsan', password: 'old-hash', deleted: false }

describe('userService.resetPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findUnique.mockResolvedValue(baseUser)
    update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...baseUser, ...data }),
    )
  })

  it('新密码哈希后落库，可用原密码校验通过，且响应不带出 password', async () => {
    const result = await resetPassword(7, 'newPass123', 1)
    const payload = update.mock.calls[0][0] as { where: unknown; data: Record<string, unknown> }

    expect(payload.where).toEqual({ id: 7 })
    expect(payload.data.password).not.toBe('newPass123')
    expect(await bcrypt.compare('newPass123', String(payload.data.password))).toBe(true)
    expect(result).not.toHaveProperty('password')
  })

  it('目标用户不存在时抛出 USER_NOT_FOUND，且不写库', async () => {
    findUnique.mockResolvedValue(null)
    await expect(resetPassword(999, 'newPass123', 1)).rejects.toMatchObject({
      code: ErrorCode.USER_NOT_FOUND,
      statusCode: 404,
    })
    expect(update).not.toHaveBeenCalled()
  })

  it('已软删除的用户同样视为不存在', async () => {
    findUnique.mockResolvedValue({ ...baseUser, deleted: true })
    await expect(resetPassword(7, 'newPass123', 1)).rejects.toMatchObject({
      code: ErrorCode.USER_NOT_FOUND,
    })
    expect(update).not.toHaveBeenCalled()
  })

  it('service 对象导出 resetPassword', () => {
    expect(typeof userService.resetPassword).toBe('function')
  })
})
