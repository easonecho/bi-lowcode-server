/**
 * RBAC 中间件单测: 按角色编码判定管理员、合并多角色权限码、角色禁用时 fail-closed。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/utils/role-cache', () => ({
  getRoleInfo: vi.fn(),
}))

import { getRoleInfo } from '../src/utils/role-cache'
import { requireAdmin, requireAnyPermission, requirePermission } from '../src/middleware/role'
import { BizException } from '../src/utils/biz-error'
import { ErrorCode } from '../src/constants/error-code'

const getRoleInfoMock = vi.mocked(getRoleInfo)

function makeCtx(user: Record<string, unknown>) {
  return { state: { user } } as any
}

function role(overrides: Record<string, unknown> = {}) {
  return {
    permissions: [] as string[],
    dsType: 'self',
    code: 'USER',
    deleted: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('requirePermission', () => {
  it('命中角色权限码时放行', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['dataset:view'] }))
    const next = vi.fn()
    await requirePermission('dataset:view')(makeCtx({ userId: 1, roleId: 7 }), next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('通配权限 * 放行所有权限', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['*'] }))
    const next = vi.fn()
    await requirePermission('user:delete')(makeCtx({ userId: 1, roleId: 7 }), next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('多角色权限取并集: 主角色无权限但附加角色有权限时放行', async () => {
    getRoleInfoMock.mockImplementation(async (roleId: number) =>
      roleId === 8
        ? role({ permissions: ['user:delete'] })
        : role({ permissions: ['dataset:view'] }),
    )
    const next = vi.fn()
    await requirePermission('user:delete')(makeCtx({ userId: 1, roleId: 7, roleIds: [7, 8] }), next)
    expect(getRoleInfoMock).toHaveBeenCalledTimes(2)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('缺少权限时抛出 403', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['dataset:view'] }))
    await expect(
      requirePermission('user:delete')(makeCtx({ userId: 1, roleId: 7 }), vi.fn()),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN })
  })

  it('角色被删除时 fail-closed', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ deleted: true, permissions: ['*'] }))
    await expect(
      requirePermission('dataset:view')(makeCtx({ userId: 1, roleId: 7 }), vi.fn()),
    ).rejects.toBeInstanceOf(BizException)
  })

  it('角色编码 ADMIN 但 permissions 为空时仍放行', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ code: 'ADMIN', permissions: [] }))
    const next = vi.fn()
    await requirePermission('system:user:list')(makeCtx({ userId: 1, roleId: 7 }), next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('已删除的 ADMIN 角色不放行', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ code: 'ADMIN', deleted: true, permissions: [] }))
    await expect(
      requirePermission('system:user:list')(makeCtx({ userId: 1, roleId: 7 }), vi.fn()),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN })
  })
})

describe('requireAnyPermission', () => {
  it('命中任一权限码时放行', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['system:user:add'] }))
    const next = vi.fn()
    await requireAnyPermission(['system:role:list', 'system:user:add'])(
      makeCtx({ userId: 1, roleId: 7 }),
      next,
    )
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('全部未命中时抛出 403', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['system:role:list'] }))
    await expect(
      requireAnyPermission(['system:user:add', 'system:user:edit'])(
        makeCtx({ userId: 1, roleId: 7 }),
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN })
  })

  it('超管通配权限放行', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ permissions: ['*'] }))
    const next = vi.fn()
    await requireAnyPermission(['system:user:add'])(makeCtx({ userId: 1, roleId: 7 }), next)
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('requireAdmin', () => {
  it('角色编码为 ADMIN 时放行 (不再依赖 roleId=1)', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ code: 'ADMIN' }))
    const next = vi.fn()
    await requireAdmin(makeCtx({ userId: 1, roleId: 9 }), next)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('普通角色被拒绝', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ code: 'USER' }))
    await expect(requireAdmin(makeCtx({ userId: 1, roleId: 9 }), vi.fn())).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    })
  })

  it('已删除的 ADMIN 角色被拒绝', async () => {
    getRoleInfoMock.mockResolvedValueOnce(role({ code: 'ADMIN', deleted: true }))
    await expect(requireAdmin(makeCtx({ userId: 1, roleId: 9 }), vi.fn())).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    })
  })
})
