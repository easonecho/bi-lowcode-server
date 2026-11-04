/**
 * 后端集成测试 (supertest 直接调用 Koa app, 不监听端口)
 * 依赖: 本地 MySQL 可连 + 种子管理员 admin/admin123
 * 无数据库时整组测试自动跳过 (skipIf), 不影响纯单元测试
 * Redis 未初始化 (仅 server.ts 调用 initRedis), 因此走进程内回退实现, 结果确定
 */
import request from 'supertest'
import { afterAll, describe, expect, it } from 'vitest'

import app from '../src/app'
import { prisma } from '../src/config/prisma'

let dbAvailable = false
try {
  await prisma.$queryRaw`SELECT 1`
  dbAvailable = true
} catch {
  dbAvailable = false
}

const api = () => request(app.callback())
const auth = (token: string) => ({ Authorization: `Bearer ${token}` })

afterAll(async () => {
  await prisma.$disconnect()
})

describe.skipIf(!dbAvailable)('后端集成测试', () => {
  it('公开端点: 健康检查 / 未知路由 / 无效分享链接', async () => {
    const live = await api().get('/api/health/live')
    expect(live.status).toBe(200)

    // 非公开路径未带 token 时在认证中间件被拦截
    const unknown = await api().get('/api/not-exists')
    expect(unknown.status).toBe(401)

    const share = await api().get('/api/public/dashboards/dash_invalid_token')
    expect(share.status).toBe(404)
    // 公开分享响应禁止缓存
    expect(String(share.headers['cache-control'])).toContain('no-store')
  })

  it('认证链路: 登录失败 → 登录成功 → 受保护接口 → 刷新 → 登出 → 旧 token 失效', async () => {
    const bad = await api()
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'wrong-password' })
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe(20003)

    const login = await api()
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'admin123' })
    expect(login.status).toBe(200)
    const accessToken: string = login.body.data.accessToken
    const refreshToken: string = login.body.data.refreshToken
    expect(accessToken).toBeTruthy()
    expect(refreshToken).toBeTruthy()
    expect(login.body.data.user.username).toBe('admin')

    // 未携带 token 访问受保护接口 -> 401
    const noToken = await api().get('/api/datasets')
    expect(noToken.status).toBe(401)

    // 管理员在线列表应包含刚登录的 admin
    const online = await api().get('/api/monitor/online').set(auth(accessToken))
    expect(online.status).toBe(200)
    expect(Array.isArray(online.body.data)).toBe(true)
    expect(online.body.data.some((u: { username: string }) => u.username === 'admin')).toBe(true)

    // 刷新 token
    const refreshed = await api().post('/api/auth/refresh').send({ refreshToken })
    expect(refreshed.status).toBe(200)
    expect(refreshed.body.data.accessToken).toBeTruthy()

    // 登出 (拉黑 access + refresh)
    const logout = await api()
      .post('/api/auth/logout')
      .set(auth(accessToken))
      .send({ refreshToken })
    expect(logout.status).toBe(200)

    // 已作废的 access token 不再可用
    const afterLogout = await api().get('/api/monitor/online').set(auth(accessToken))
    expect(afterLogout.status).toBe(401)
    expect(String(afterLogout.body.message)).toContain('作废')
  })

  it('认证 Cookie 与 CSRF: HttpOnly refresh Cookie → 缺 CSRF 拒绝 → 带 CSRF 刷新并轮换', async () => {
    const agent = request.agent(app.callback())
    const login = await agent
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'admin123' })
    expect(login.status).toBe(200)

    const setCookie = (login.headers['set-cookie'] ?? []) as unknown as string[]
    const refreshFlag = setCookie.find((c) => c.startsWith('bi_refresh='))
    const csrfFlag = setCookie.find((c) => c.startsWith('bi_csrf='))
    expect(refreshFlag).toBeTruthy()
    expect(csrfFlag).toBeTruthy()
    // refresh Cookie 必须 HttpOnly, CSRF Cookie 必须可被前端 JS 读取 (Koa 输出小写属性)
    expect(refreshFlag!.toLowerCase()).toContain('httponly')
    expect(csrfFlag!.toLowerCase()).not.toContain('httponly')
    const csrfToken = csrfFlag!.split(';')[0].split('=')[1]

    // 使用 Cookie 凭据但不带 X-CSRF-Token -> 403
    const noCsrf = await agent.post('/api/auth/refresh').send({})
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.code).toBe(10003)

    // 带 CSRF 头 -> 刷新成功并重新下发 Cookie (轮换)
    const ok = await agent.post('/api/auth/refresh').set('X-CSRF-Token', csrfToken).send({})
    expect(ok.status).toBe(200)
    expect(ok.body.data.accessToken).toBeTruthy()
    const rotated = (ok.headers['set-cookie'] ?? []) as unknown as string[]
    expect(rotated.some((c) => c.startsWith('bi_refresh='))).toBe(true)

    // 旧 refresh token (登录响应体中的那个) 已被轮换拉黑 -> body 回退路径应 401
    const oldRefreshToken: string = login.body.data.refreshToken
    const oldBody = await api().post('/api/auth/refresh').send({ refreshToken: oldRefreshToken })
    expect(oldBody.status).toBe(401)
  })

  it('数据集: 列表分页正常与参数校验', async () => {
    const login = await api()
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'admin123' })
    expect(login.status).toBe(200)
    const token: string = login.body.data.accessToken

    const list = await api().get('/api/datasets?page=1&pageSize=10').set(auth(token))
    expect(list.status).toBe(200)
    expect(Array.isArray(list.body.data.list)).toBe(true)

    const invalid = await api().get('/api/datasets/abc').set(auth(token))
    expect(invalid.status).toBe(400)
  })

  it('数据集: 批量取数 (batch-query) 逐项返回且单项失败不阻断', async () => {
    const login = await api()
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'admin123' })
    expect(login.status).toBe(200)
    const token: string = login.body.data.accessToken

    const batch = await api()
      .post('/api/datasets/batch-query')
      .set(auth(token))
      .send({
        items: [
          { key: 'missing', kind: 'execute', datasetId: 999999 },
          {
            key: 'bad-query',
            kind: 'query',
            datasetId: 999999,
            query: { metrics: [{ field: 'x', aggregate: 'sum' }] },
          },
        ],
      })

    expect(batch.status).toBe(200)
    expect(Array.isArray(batch.body.data)).toBe(true)
    expect(batch.body.data).toHaveLength(2)
    expect(batch.body.data[0].key).toBe('missing')
    expect(batch.body.data[0].ok).toBe(false)
    // 单项失败只影响该项, 另一项仍返回自己的错误结果
    expect(batch.body.data[1].key).toBe('bad-query')
    expect(batch.body.data[1].ok).toBe(false)

    // 超过 20 项被 DTO 拦截
    const tooMany = await api()
      .post('/api/datasets/batch-query')
      .set(auth(token))
      .send({
        items: Array.from({ length: 21 }, (_, i) => ({
          kind: 'execute',
          datasetId: i + 1,
        })),
      })
    expect(tooMany.status).toBe(400)

    // 筛选候选值: 空字段被 DTO 拦截
    const badDistinct = await api()
      .post('/api/datasets/999999/distinct')
      .set(auth(token))
      .send({ field: '' })
    expect(badDistinct.status).toBe(400)

    // 数据集不存在/越权 -> 404, 不返回候选值
    const missingDistinct = await api()
      .post('/api/datasets/999999/distinct')
      .set(auth(token))
      .send({ field: 'region', limit: 20 })
    expect(missingDistinct.status).toBe(404)

    // 公开分享 token 无效 -> 404
    const publicMissing = await api()
      .post('/api/public/dashboards/dash_invalid_token/datasets/1/distinct')
      .send({ field: 'region' })
    expect(publicMissing.status).toBe(404)
  })
})
