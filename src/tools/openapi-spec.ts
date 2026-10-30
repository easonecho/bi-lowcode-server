/**
 * ============================================================================
 * OpenAPI 规范构建器
 * ============================================================================
 * 设计取舍：
 * - `config/swagger.ts` 里手写的接口文档长期只覆盖少数早期模块，随着 20+ 个路由模块
 *   陆续加入而严重滞后，导致「文档里有的接口代码里没有 / 代码里有的接口文档里没有」。
 * - 这里从各路由模块实例的 `stack` 中扫描出**真实注册**的 method + path，
 *   与手写文档合并：能匹配上的沿用完整文档，匹配不上的自动生成占位条目。
 * - 手写了但代码里不存在的条目会被丢弃（并在 CLI 里提示），保证产物 = 代码事实。
 * - 产物必须字节级确定（排序 + 固定 servers），否则 CI 的「文档未同步」检查会产生噪音。
 * ============================================================================
 */

import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

import { swaggerSpec } from '../config/swagger'

/** 需要写入规范的 HTTP 方法（HEAD/OPTIONS 交给 allowedMethods 处理，不进文档） */
const DOCUMENTED_METHODS = ['get', 'post', 'put', 'delete', 'patch'] as const
type DocumentedMethod = (typeof DOCUMENTED_METHODS)[number]

/**
 * 路由文件名（去掉 .routes.ts）→ 文档分组标签。
 * 自动发现路由文件，新增模块无需改这里；未登记的模块用文件名作为标签。
 */
const TAG_BY_ROUTE_FILE: Record<string, string> = {
  auth: '认证',
  user: '用户管理',
  role: '角色管理',
  department: '部门管理',
  position: '岗位管理',
  menu: '菜单管理',
  dict: '数据字典',
  'system-config': '系统配置',
  datasource: '数据源管理',
  dataset: '数据集管理',
  dashboard: '仪表板管理',
  'dashboard-version': '仪表板版本',
  'dashboard-group': '仪表板分组',
  'dashboard-template': '仪表板模板',
  chart: '图表管理',
  export: '数据导出',
  health: '健康检查',
  share: '分享',
  'operation-log': '操作日志',
  'scheduled-task': '定时任务',
  monitor: '系统监控',
  material: '素材管理',
  alert: '告警',
  report: '报表',
  lineage: '数据血缘',
  usage: '使用分析',
  metrics: '运行指标',
}

/**
 * 路由模块所在目录。
 * 不用 import.meta.url / __dirname：本项目同时存在「tsx 直跑源码」和「tsc 编译后跑 dist」两种执行方式，
 * 而 tsconfig 是 CommonJS，import.meta 会让 tsc 报错。两者都是从仓库根目录运行，用 cwd 足够稳。
 */
function resolveModulesDir(): string {
  const candidates = [
    path.join(process.cwd(), 'src', 'modules'),
    path.join(process.cwd(), 'dist', 'modules'),
  ]
  const hit = candidates.find((dir) => fs.existsSync(dir))
  if (!hit) {
    throw new Error(`找不到路由模块目录，请在仓库根目录执行（已尝试: ${candidates.join(', ')}）`)
  }
  return hit
}

/** 收集所有路由模块文件（同时兼容 tsx 直跑 .ts 与编译后跑 .js） */
function findRouteFiles(): string[] {
  const modulesDir = resolveModulesDir()
  const found: string[] = []
  for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dirPath = path.join(modulesDir, entry.name)
    for (const file of fs.readdirSync(dirPath)) {
      if (/\.routes\.(ts|js)$/.test(file)) found.push(path.join(dirPath, file))
    }
  }
  return found.sort()
}

interface LoadedRouter {
  tag: string
  router: unknown
}

/** 首次加载要导入 20+ 个路由模块（连带 Prisma 等），结果缓存，避免重复付出导入开销 */
let routersPromise: Promise<LoadedRouter[]> | null = null

function loadRouters(): Promise<LoadedRouter[]> {
  routersPromise ??= discoverRouters()
  return routersPromise
}

/** 动态加载路由实例（自动发现，避免手写清单随模块增加而漏项） */
async function discoverRouters(): Promise<LoadedRouter[]> {
  const files = findRouteFiles()
  const loaded = await Promise.all(
    files.map(async (file): Promise<LoadedRouter | null> => {
      const stem = path.basename(file).replace(/\.routes\.(ts|js)$/, '')
      const mod = (await import(pathToFileURL(file).href)) as { default?: unknown }
      if (!mod.default) return null
      return { tag: TAG_BY_ROUTE_FILE[stem] ?? stem, router: mod.default }
    }),
  )
  return loaded.filter((item): item is LoadedRouter => item !== null)
}

type OperationObject = Record<string, unknown>
type PathItemObject = Partial<Record<DocumentedMethod, OperationObject>>

interface RouteEntry {
  method: DocumentedMethod
  /** OpenAPI 风格路径，参数用 {name} 表示 */
  path: string
  tag: string
}

/** Koa Router 的栈层结构（只取本文件需要的字段） */
interface RouterLayer {
  methods?: string[]
  path?: string
}

/**
 * 把 Koa 的 `:id` 参数写法转成 OpenAPI 的 `{id}` 写法
 */
export function normalizeRoutePath(rawPath: string): string {
  // 1. 参数替换：`/users/:id` → `/users/{id}`
  const withParams = rawPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
  // 2. 去掉末尾斜杠（根路径 '/' 保留）
  return withParams.length > 1 ? withParams.replace(/\/+$/, '') : withParams
}

/**
 * 扫描所有路由模块，产出「方法 + 路径 + 分组」列表（已去重、已排序）
 */
export async function collectRoutes(): Promise<RouteEntry[]> {
  const seen = new Map<string, RouteEntry>()

  for (const { tag, router } of await loadRouters()) {
    const layers = (router as unknown as { stack?: RouterLayer[] }).stack ?? []
    for (const layer of layers) {
      const path = layer.path ? normalizeRoutePath(layer.path) : ''
      if (!path) continue
      for (const method of layer.methods ?? []) {
        const lower = method.toLowerCase() as DocumentedMethod
        if (!DOCUMENTED_METHODS.includes(lower)) continue
        const key = `${lower} ${path}`
        if (!seen.has(key)) seen.set(key, { method: lower, path, tag })
      }
    }
  }

  return [...seen.values()].sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  )
}

/**
 * 深拷贝并按 key 排序，保证序列化结果稳定
 */
function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortDeep((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

function emptyOperation(entry: RouteEntry): OperationObject {
  return {
    tags: [entry.tag],
    summary: `${entry.method.toUpperCase()} ${entry.path}`,
    description: '由路由扫描自动收录；请求体 / 响应结构尚未补充文档，接入时可参考 DTO 定义。',
    security: [{ BearerAuth: [] }],
    responses: { '200': { description: '成功' } },
  }
}

/**
 * 构建最终 OpenAPI 规范：真实路由 ∪ 手写文档
 */
export async function buildOpenApiSpec(): Promise<Record<string, unknown>> {
  const curated = (swaggerSpec as unknown as { paths?: Record<string, PathItemObject> }).paths ?? {}
  const paths: Record<string, PathItemObject> = {}

  for (const entry of await collectRoutes()) {
    const documented = curated[entry.path]?.[entry.method]
    paths[entry.path] = paths[entry.path] ?? {}
    paths[entry.path][entry.method] = documented ?? emptyOperation(entry)
  }

  return sortDeep({
    ...swaggerSpec,
    // 固定 servers，避免产物随开发机端口/环境变量变化（文档仍可通过反向代理同源访问）
    servers: [
      { url: 'http://localhost:3000', description: '本地开发' },
      { url: '/', description: '同源部署（前端反向代理 /api）' },
    ],
    paths,
  }) as Record<string, unknown>
}

/**
 * 手写文档中存在、但代码里未注册的接口，供 CLI 提示使用
 */
export async function findStaleDocumentedPaths(): Promise<string[]> {
  const curated = (swaggerSpec as unknown as { paths?: Record<string, PathItemObject> }).paths ?? {}
  const registered = new Set((await collectRoutes()).map((r) => r.path))
  return Object.keys(curated)
    .filter((path) => !registered.has(path))
    .sort()
}

/** 序列化为稳定文本（2 空格缩进 + 末尾换行） */
export function serializeSpec(spec: Record<string, unknown>): string {
  return `${JSON.stringify(sortDeep(spec), null, 2)}\n`
}
