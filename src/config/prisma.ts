/**
 * ============================================================================
 * BI 低代码平台 - Prisma 数据库客户端
 * ============================================================================
 * 单例模式创建 Prisma 客户端，避免开发模式下热重载创建多个连接
 * ============================================================================
 */

import { PrismaClient } from '@prisma/client'

import { config } from '../config'
import logger from '../utils/logger'

// 声明全局变量类型（避免 TypeScript 报错）
const globalForPrisma = global as unknown as {
  prisma: PrismaClient | undefined
  // 慢查询中间件是否已注册 (热重载复用同一实例时避免重复注册)
  prismaSlowQueryHook?: boolean
}

// 创建 Prisma 客户端实例
// - 开发模式输出 SQL 查询日志; 生产模式仅输出 warn/error, 避免 SQL 与参数泄露到日志
const isProduction = process.env.NODE_ENV === 'production'
export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: isProduction ? ['warn', 'error'] : ['query', 'info', 'warn', 'error'],
  })

// 在开发模式下将 prisma 挂载到全局对象，防止热重载时创建多个连接
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma
}

// ============================================================================
// 慢查询日志
// ============================================================================
// 外部数据源慢查询已在 utils/db-pool.ts 记录, 这里补上平台库(Prisma)一侧:
// 操作耗时超过 config.slowQueryMs 时记录 warn, 便于回答「客户说慢, 慢在哪」。
// 测试环境不注册, 避免污染测试输出; 阈值 <= 0 视为关闭。
if (config.slowQueryMs > 0 && config.nodeEnv !== 'test' && !globalForPrisma.prismaSlowQueryHook) {
  prisma.$use(async (params, next) => {
    const startedAt = Date.now()
    const result = await next(params)
    const durationMs = Date.now() - startedAt
    if (durationMs >= config.slowQueryMs) {
      logger.warn(
        {
          module: 'prisma',
          model: params.model ?? 'raw',
          action: params.action,
          durationMs,
          // 只记录参数键名: where/data 中可能含密码哈希等敏感值, 不能整体落日志
          argKeys:
            params.args && typeof params.args === 'object'
              ? Object.keys(params.args).slice(0, 8)
              : undefined,
        },
        '数据库慢查询',
      )
    }
    return result
  })
  globalForPrisma.prismaSlowQueryHook = true
}
