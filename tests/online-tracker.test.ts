import { describe, it, expect, afterEach } from 'vitest'

import {
  getOnlineCount,
  getOnlineUsers,
  kickUser,
  refreshOnlineUser,
  removeOnlineUser,
  trackOnlineUser,
} from '../src/utils/online-tracker'

function makeUser(userId: number, username: string) {
  return { userId, username, roleId: 1, tenantId: 1 }
}

afterEach(() => {
  removeOnlineUser(1)
  removeOnlineUser(2)
})

describe('online-tracker (无 Redis 时进程内回退)', () => {
  it('登录跟踪后出现在在线列表并可计数', async () => {
    trackOnlineUser(makeUser(1, 'alice'), '10.0.0.1')

    const users = await getOnlineUsers()
    expect(users.some((u) => u.userId === 1 && u.username === 'alice')).toBe(true)
    expect(getOnlineCount()).toBeGreaterThanOrEqual(1)
  })

  it('登出后移出在线表', async () => {
    trackOnlineUser(makeUser(1, 'alice'), '10.0.0.1')
    removeOnlineUser(1)

    const users = await getOnlineUsers()
    expect(users.some((u) => u.userId === 1)).toBe(false)
  })

  it('kickUser 返回是否曾在线', async () => {
    trackOnlineUser(makeUser(2, 'bob'), '10.0.0.2')
    expect(await kickUser(2)).toBe(true)
    expect(await kickUser(2)).toBe(false)
  })

  it('refreshOnlineUser 刷新最后活跃时间', async () => {
    trackOnlineUser(makeUser(1, 'alice'), '10.0.0.1')
    const before = (await getOnlineUsers()).find((u) => u.userId === 1)!

    await new Promise((r) => setTimeout(r, 10))
    refreshOnlineUser(1, '10.0.0.9')
    const after = (await getOnlineUsers()).find((u) => u.userId === 1)!

    expect(after.lastActiveAt.getTime()).toBeGreaterThanOrEqual(before.lastActiveAt.getTime())
    expect(after.ip).toBe('10.0.0.9')
  })
})
