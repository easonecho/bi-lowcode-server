/**
 * 前端权限码来源: Role.permissions 与 Menu.perms 合并
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  getRoleInfo: vi.fn(),
  getTenantId: vi.fn(),
}))

vi.mock('../src/config/prisma', () => ({
  prisma: { menu: { findMany: mocks.findMany } },
}))

vi.mock('../src/utils/request-context', () => ({
  getTenantId: mocks.getTenantId,
  ensureTenantScope: vi.fn(),
  getAuditUsername: vi.fn(),
}))

vi.mock('../src/utils/role-cache', () => ({
  getRoleInfo: mocks.getRoleInfo,
}))

import { getPermsByRoleIds } from '../src/modules/menu/menu.service'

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
  mocks.getTenantId.mockReturnValue(1)
})

describe('getPermsByRoleIds', () => {
  it('返回角色权限与菜单权限的并集', async () => {
    mocks.getRoleInfo.mockResolvedValue(role({ permissions: ['system:user:add'] }))
    mocks.findMany.mockResolvedValue([{ perms: 'system:user:list,system:user:add' }])

    await expect(getPermsByRoleIds([7])).resolves.toEqual(['system:user:add', 'system:user:list'])
    expect(mocks.findMany).toHaveBeenCalledTimes(1)
  })

  it('超管直接返回通配符且不查菜单', async () => {
    mocks.getRoleInfo.mockResolvedValue(role({ code: 'ADMIN', permissions: [] }))

    await expect(getPermsByRoleIds([7])).resolves.toEqual(['*'])
    expect(mocks.findMany).not.toHaveBeenCalled()
  })

  it('已删除角色不贡献角色权限', async () => {
    mocks.getRoleInfo.mockResolvedValue(
      role({ deleted: true, permissions: ['system:user:remove'] }),
    )
    mocks.findMany.mockResolvedValue([{ perms: 'system:user:list' }])

    await expect(getPermsByRoleIds([7])).resolves.toEqual(['system:user:list'])
  })

  it('无角色时返回空数组且不查库', async () => {
    await expect(getPermsByRoleIds([])).resolves.toEqual([])
    expect(mocks.findMany).not.toHaveBeenCalled()
  })
})
