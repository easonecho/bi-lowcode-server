import { describe, it, expect } from 'vitest'

import {
  blacklistSize,
  blacklistToken,
  blacklistTokens,
  isTokenBlacklisted,
  purgeExpired,
} from '../src/utils/token-blacklist'

describe('token-blacklist (无 Redis 时进程内回退)', () => {
  it('拉黑后立即生效, 未拉黑 token 返回 false', async () => {
    blacklistToken('token-a', Date.now() + 60_000)
    expect(await isTokenBlacklisted('token-a')).toBe(true)
    expect(await isTokenBlacklisted('token-unknown')).toBe(false)
  })

  it('已过期时间戳的 token 不入黑名单', async () => {
    blacklistToken('token-expired', Date.now() - 1000)
    expect(await isTokenBlacklisted('token-expired')).toBe(false)
  })

  it('purgeExpired 清理过期条目, 保留未过期条目', async () => {
    blacklistToken('token-soon', Date.now() + 10)
    blacklistToken('token-later', Date.now() + 60_000)
    await new Promise((r) => setTimeout(r, 20))

    const before = blacklistSize()
    const removed = purgeExpired()

    expect(removed).toBeGreaterThanOrEqual(1)
    expect(blacklistSize()).toBe(before - removed)
    expect(await isTokenBlacklisted('token-soon')).toBe(false)
    expect(await isTokenBlacklisted('token-later')).toBe(true)
  })

  it('blacklistTokens 批量拉黑', async () => {
    blacklistTokens([
      { token: 'token-b1', expireAtMs: Date.now() + 60_000 },
      { token: 'token-b2', expireAtMs: Date.now() + 60_000 },
    ])
    expect(await isTokenBlacklisted('token-b1')).toBe(true)
    expect(await isTokenBlacklisted('token-b2')).toBe(true)
  })
})
