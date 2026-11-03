/**
 * 认证安全单测: 登录失败锁定 + tokenVersion 缓存
 * Redis 一律模拟不可用, 验证进程内回退实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/utils/redis', () => ({
  getRedis: () => null,
}))

vi.mock('../src/config/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}))

import { config } from '../src/config'
import { prisma } from '../src/config/prisma'
import { BizException } from '../src/utils/biz-error'
import {
  assertLoginAllowed,
  recordLoginFailure,
  resetLoginFailures,
  resetLoginGuardForTest,
} from '../src/utils/login-guard'
import {
  INVALID_TOKEN_VERSION,
  bumpAuthVersion,
  getAuthVersion,
  resetAuthVersionCacheForTest,
} from '../src/utils/auth-version'

const findUniqueMock = vi.mocked(prisma.user.findUnique)
const updateMock = vi.mocked(prisma.user.update)

beforeEach(() => {
  resetLoginGuardForTest()
  resetAuthVersionCacheForTest()
  vi.clearAllMocks()
  vi.useRealTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('login-guard (Redis 不可用时回退进程内)', () => {
  const identifier = 'admin:127.0.0.1'

  it('连续失败达到阈值后锁定, 登录成功重置后解锁', async () => {
    for (let i = 0; i < config.loginMaxFailures; i++) {
      await recordLoginFailure(identifier)
    }

    await expect(assertLoginAllowed(identifier)).rejects.toBeInstanceOf(BizException)

    await resetLoginFailures(identifier)
    await expect(assertLoginAllowed(identifier)).resolves.toBeUndefined()
  })

  it('未达到阈值时仍可尝试登录', async () => {
    await recordLoginFailure(identifier)
    await expect(assertLoginAllowed(identifier)).resolves.toBeUndefined()
  })

  it('锁定时间结束后自动解锁', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    for (let i = 0; i < config.loginMaxFailures; i++) {
      await recordLoginFailure(identifier)
    }
    await expect(assertLoginAllowed(identifier)).rejects.toBeInstanceOf(BizException)

    vi.advanceTimersByTime(config.loginLockMs + 1_000)
    await expect(assertLoginAllowed(identifier)).resolves.toBeUndefined()
  })
})

describe('auth-version', () => {
  it('正常用户返回 tokenVersion 并缓存', async () => {
    findUniqueMock.mockResolvedValueOnce({
      tokenVersion: 7,
      deleted: false,
      status: 1,
    } as any)

    await expect(getAuthVersion(1)).resolves.toBe(7)
    // 第二次命中进程内缓存, 不再查库
    await expect(getAuthVersion(1)).resolves.toBe(7)
    expect(findUniqueMock).toHaveBeenCalledTimes(1)
  })

  it('不存在/已删除/已禁用用户返回 INVALID_TOKEN_VERSION', async () => {
    findUniqueMock.mockResolvedValueOnce({ tokenVersion: 0, deleted: true, status: 1 } as any)
    await expect(getAuthVersion(2)).resolves.toBe(INVALID_TOKEN_VERSION)

    findUniqueMock.mockResolvedValueOnce({ tokenVersion: 0, deleted: false, status: 0 } as any)
    await expect(getAuthVersion(3)).resolves.toBe(INVALID_TOKEN_VERSION)

    findUniqueMock.mockResolvedValueOnce(null)
    await expect(getAuthVersion(4)).resolves.toBe(INVALID_TOKEN_VERSION)
  })

  it('bump 后缓存立即更新为新版本', async () => {
    updateMock.mockResolvedValueOnce({ tokenVersion: 9 } as any)

    await expect(bumpAuthVersion(1)).resolves.toBe(9)
    await expect(getAuthVersion(1)).resolves.toBe(9)
    expect(findUniqueMock).not.toHaveBeenCalled()
  })
})
