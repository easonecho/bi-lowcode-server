import { describe, expect, it } from 'vitest'
import { getAuditUsername, runWithContext } from '../src/utils/request-context'

describe('getAuditUsername', () => {
  it('无请求上下文时回退为 system', () => {
    expect(getAuditUsername()).toBe('system')
  })

  it('HTTP 请求链路返回当前登录用户名', async () => {
    await runWithContext(
      {
        tenantId: 1,
        userId: 7,
        roleId: 2,
        dsType: 'all',
        username: 'alice',
      },
      async () => {
        expect(getAuditUsername()).toBe('alice')
      },
    )
  })

  it('用户名为空时回退为 system', async () => {
    await runWithContext(
      {
        tenantId: 1,
        userId: 7,
        roleId: 2,
        dsType: 'all',
        username: '',
      },
      async () => {
        expect(getAuditUsername()).toBe('system')
      },
    )
  })
})
