import { describe, it, expect } from 'vitest'

import { checkFixedWindow, type RateLimitRedis } from '../src/middleware/rate-limit'
import { buildDatasetCacheKey } from '../src/utils/cache'

/** 假 Redis: 固定窗口计数 + TTL */
class FakeRateLimitRedis implements RateLimitRedis {
  counts = new Map<string, number>()
  ttls = new Map<string, number>()
  pexpireCalls: Array<[string, number]> = []

  incr = async (key: string): Promise<number> => {
    const next = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, next)
    return next
  }

  pexpire = async (key: string, ms: number): Promise<number> => {
    this.pexpireCalls.push([key, ms])
    this.ttls.set(key, ms)
    return 1
  }

  pttl = async (key: string): Promise<number> => {
    return this.ttls.get(key) ?? -2
  }
}

describe('checkFixedWindow', () => {
  it('窗口内前 max 次放行, 超出后拒绝并返回剩余秒数', async () => {
    const redis = new FakeRateLimitRedis()
    const key = 'bi:rl:login:1.2.3.4'

    for (let i = 1; i <= 3; i++) {
      const decision = await checkFixedWindow(redis, key, 3, 60_000)
      expect(decision.allowed).toBe(true)
    }

    const denied = await checkFixedWindow(redis, key, 3, 60_000)
    expect(denied.allowed).toBe(false)
    expect(denied.retryAfterSec).toBe(60)
  })

  it('首次请求设置窗口过期时间, 后续请求不再重复设置', async () => {
    const redis = new FakeRateLimitRedis()
    const key = 'bi:rl:global:1.2.3.4'

    await checkFixedWindow(redis, key, 10, 30_000)
    await checkFixedWindow(redis, key, 10, 30_000)

    expect(redis.pexpireCalls).toEqual([[key, 30_000]])
  })

  it('key 无过期时间 (pttl=-1) 时按整窗口计算 Retry-After', async () => {
    const redis = new FakeRateLimitRedis()
    const key = 'bi:rl:register:1.2.3.4'
    redis.counts.set(key, 99)

    const decision = await checkFixedWindow(redis, key, 3, 60_000)
    expect(decision.allowed).toBe(false)
    expect(decision.retryAfterSec).toBe(60)
  })
})

describe('buildDatasetCacheKey', () => {
  it('包含租户/数据集/limit 片段, 供内存与 Redis 前缀清理复用', () => {
    expect(buildDatasetCacheKey(1, 2)).toBe('ds:1:2:nolimit')
    expect(buildDatasetCacheKey(1, 2, 100)).toBe('ds:1:2:100')
    expect(buildDatasetCacheKey(9, 8, 0)).toBe('ds:9:8:0')
  })
})
