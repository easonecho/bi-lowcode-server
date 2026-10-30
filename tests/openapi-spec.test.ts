/**
 * OpenAPI 契约守卫
 * 目的：swagger.json 由路由扫描生成，路由新增/改名后若忘记重新导出，这里直接失败，
 * 避免再次出现「文档里的接口代码里没有、前端按文档调用却 404」的问题。
 */
import fs from 'fs'
import path from 'path'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  buildOpenApiSpec,
  collectRoutes,
  findStaleDocumentedPaths,
  normalizeRoutePath,
  serializeSpec,
  type RouteEntry,
} from '../src/tools/openapi-spec'

const swaggerPath = path.join(process.cwd(), 'swagger.json')

/** Git 可能按平台换行符检出文件，比较前统一成 LF */
const toLf = (text: string): string => text.replace(/\r\n/g, '\n')

describe('OpenAPI 契约生成', () => {
  // 首次扫描要动态导入全部路由模块（连带 Prisma），并行跑全量测试时可能超过默认 5s
  let routes: RouteEntry[] = []

  beforeAll(async () => {
    routes = await collectRoutes()
  }, 60_000)

  it('Koa 的 :id 参数会被转成 OpenAPI 的 {id} 写法', () => {
    expect(normalizeRoutePath('/api/users/:id')).toBe('/api/users/{id}')
    expect(normalizeRoutePath('/api/datasets/:id/row-permissions/:ruleId')).toBe(
      '/api/datasets/{id}/row-permissions/{ruleId}',
    )
    expect(normalizeRoutePath('/api/users/')).toBe('/api/users')
    expect(normalizeRoutePath('/')).toBe('/')
  })

  it('扫描到的路由不重复，且每个都有方法', () => {
    expect(routes.length).toBeGreaterThan(50)
    const keys = new Set(routes.map((r) => `${r.method} ${r.path}`))
    expect(keys.size).toBe(routes.length)
  })

  it('手写文档不应包含代码中不存在的路径', async () => {
    expect(await findStaleDocumentedPaths()).toEqual([])
  })

  it('swagger.json 与代码路由保持同步（改动路由后请执行 npm run openapi:export）', async () => {
    const expected = serializeSpec(await buildOpenApiSpec())
    const actual = toLf(fs.readFileSync(swaggerPath, 'utf-8'))
    expect(actual).toBe(expected)
  }, 60_000)
})
