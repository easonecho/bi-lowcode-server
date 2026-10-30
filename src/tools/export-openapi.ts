/**
 * 导出 OpenAPI 规范到仓库根目录 swagger.json
 * 用法: npm run openapi:export
 */
import fs from 'fs'
import path from 'path'
import { buildOpenApiSpec, findStaleDocumentedPaths, serializeSpec } from './openapi-spec'

async function main(): Promise<void> {
  const target = path.join(process.cwd(), 'swagger.json')
  const spec = await buildOpenApiSpec()
  fs.writeFileSync(target, serializeSpec(spec), 'utf8')

  const pathCount = Object.keys(spec.paths as Record<string, unknown>).length
  // eslint-disable-next-line no-console -- CLI 需要向终端输出执行结果
  console.log(`[openapi] 已写入 ${path.relative(process.cwd(), target)}（${pathCount} 个路径）`)

  const stale = await findStaleDocumentedPaths()
  if (stale.length > 0) {
    console.warn(
      `[openapi] 以下手写文档条目在代码中已不存在，已被剔除（请同步删除 config/swagger.ts 中的对应片段）:\n  ${stale.join('\n  ')}`,
    )
  }
}

void main()
