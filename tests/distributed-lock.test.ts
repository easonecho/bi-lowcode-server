import { describe, it, expect } from 'vitest'

import { withLock, type LockRedis } from '../src/utils/distributed-lock'

/** 假 Redis: 实现 SET NX PX + compare-and-del Lua 的语义 */
class FakeLockRedis implements LockRedis {
  store = new Map<string, string>()
  failSet = false
  lastSetArgs: any[] = []

  set = async (...args: any[]): Promise<unknown> => {
    this.lastSetArgs = args
    if (this.failSet) throw new Error('redis down')
    const [key, value, , , mode] = args
    if (mode === 'NX' && this.store.has(key)) return null
    this.store.set(key, value)
    return 'OK'
  }

  eval = async (
    _script: string,
    _numKeys: number,
    key: string,
    token: string,
  ): Promise<unknown> => {
    if (this.store.get(key) === token) {
      this.store.delete(key)
      return 1
    }
    return 0
  }
}

describe('withLock (Redis)', () => {
  it('获取锁后执行 fn, 结束后释放锁', async () => {
    const redis = new FakeLockRedis()
    const { acquired, result } = await withLock('t1', 5000, async () => 'done', redis)

    expect(acquired).toBe(true)
    expect(result).toBe('done')
    expect(redis.store.size).toBe(0)
    expect(redis.lastSetArgs.slice(2)).toEqual(['PX', 5000, 'NX'])
  })

  it('同一 key 并发时只有一方获得锁', async () => {
    const redis = new FakeLockRedis()
    let release!: () => void
    const blocker = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = withLock(
      't2',
      5000,
      async () => {
        await blocker
        return 'first'
      },
      redis,
    )

    // 等待第一个获取锁
    await new Promise((r) => setTimeout(r, 0))

    const second = await withLock('t2', 5000, async () => 'second', redis)
    expect(second.acquired).toBe(false)
    expect(second.result).toBeUndefined()

    release()
    const firstResult = await first
    expect(firstResult.acquired).toBe(true)
    expect(firstResult.result).toBe('first')
    expect(redis.store.size).toBe(0)
  })

  it('释放时校验 token, 不会误删他人锁', async () => {
    const redis = new FakeLockRedis()
    const key = 'bi:lock:t3'

    await withLock(
      't3',
      5000,
      async () => {
        // 模拟锁过期后被其他实例重新持有
        redis.store.set(key, 'other-owner-token')
      },
      redis,
    )

    expect(redis.store.get(key)).toBe('other-owner-token')
  })

  it('Redis 异常时回退进程内互斥', async () => {
    const redis = new FakeLockRedis()
    redis.failSet = true

    const { acquired, result } = await withLock('t4', 5000, async () => 42, redis)
    expect(acquired).toBe(true)
    expect(result).toBe(42)
  })

  it('未传 Redis 时使用进程内互斥', async () => {
    let release!: () => void
    const blocker = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = withLock(
      't5',
      5000,
      async () => {
        await blocker
        return 'a'
      },
      null,
    )

    await new Promise((r) => setTimeout(r, 0))
    const second = await withLock('t5', 5000, async () => 'b', null)
    expect(second.acquired).toBe(false)

    release()
    expect((await first).result).toBe('a')
  })
})
