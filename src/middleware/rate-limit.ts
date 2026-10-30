/**
 * ============================================================================
 * BI 低代码平台 - 轻量级限流中间件
 * ============================================================================
 * 不引入外部限流依赖 (保持技术栈不变), 自行实现固定窗口/令牌桶限流.
 *
 * 设计:
 *   - Redis 就绪: 固定窗口计数 (INCR + 首次 PEXPIRE), 多实例共享配额
 *   - Redis 不可用: 回退进程内 Map 令牌桶, 单实例语义不变
 *   - 超出返回 429 Too Many Requests + Retry-After 头
 *   - 桶在过期后自动从 Map 删除, 避免内存泄漏
 *
 * 用法:
 *   app.use(rateLimit({ max: 100, intervalMs: 60_000 }))   // 全局 60s 100 次
 *   router.post('/login', rateLimit({ max: 5, intervalMs: 60_000 }), ...)
 * ============================================================================
 */

import { Context, Next } from 'koa'

import { config } from '../config'
import logger from '../utils/logger'
import { getRedis } from '../utils/redis'
import { getClientIp } from '../utils/ip'
export interface RateLimitOptions {
  /** 窗口内最大请求数 (令牌桶上限) */
  max: number
  /** 时间窗口 (毫秒), 默认 60 秒 */
  intervalMs?: number
  /** 自定义 key (默认按 IP; 敏感接口可叠加用户名) */
  keyGenerator?: (ctx: Context) => string
  /** 触发限流时的提示信息 */
  message?: string
  /** 路由标识 (用于区分登录/刷新等不同桶, 默认用 method + path) */
  scope?: string
}

interface TokenBucket {
  tokens: number
  lastRefill: number
}

/** 限流所需 Redis 方法 (便于单测注入假实现) */
export interface RateLimitRedis {
  incr(key: string): Promise<number>
  pexpire(key: string, ms: number): Promise<number>
  pttl(key: string): Promise<number>
}

export interface FixedWindowDecision {
  allowed: boolean
  retryAfterSec: number
}

/**
 * Redis 固定窗口计数:
 *   - 首次请求 (count=1) 设置窗口过期时间
 *   - 超过 max 时返回剩余窗口秒数作为 Retry-After
 */
export async function checkFixedWindow(
  redis: RateLimitRedis,
  key: string,
  max: number,
  intervalMs: number,
): Promise<FixedWindowDecision> {
  const count = await redis.incr(key)
  if (count === 1) await redis.pexpire(key, intervalMs)
  if (count <= max) return { allowed: true, retryAfterSec: 0 }

  let ttl = await redis.pttl(key)
  if (ttl < 0) ttl = intervalMs // key 丢失或无过期时间时按整窗口计算
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(ttl / 1000)) }
}

let redisFallbackWarned = false
function warnRedisFallbackOnce(err: unknown): void {
  if (redisFallbackWarned) return
  redisFallbackWarned = true
  logger.warn({ err }, 'Redis 限流不可用, 回退进程内令牌桶')
}

/** 全局桶存储: key = scope:ip[:userKey] */
const buckets = new Map<string, TokenBucket>()

/** 定时清理过期桶 (每 5 分钟扫描一次, 1 小时未访问则删除) */
const GC_INTERVAL_MS = 5 * 60 * 1000
const BUCKET_TTL_MS = 60 * 60 * 1000
let gcStarted = false
function startGc(): void {
  if (gcStarted) return
  gcStarted = true
  const timer = setInterval(() => {
    const now = Date.now()
    let removed = 0
    buckets.forEach((bucket, key) => {
      if (now - bucket.lastRefill > BUCKET_TTL_MS) {
        buckets.delete(key)
        removed++
      }
    })
    if (removed > 0 && process.env.LOG_LEVEL === 'trace') {
      // 极少触发, 不打日志避免噪音
    }
  }, GC_INTERVAL_MS)
  timer.unref?.()
}

/**
 * 限流中间件工厂
 */
export function rateLimit(options: RateLimitOptions) {
  const {
    max,
    intervalMs = 60_000,
    keyGenerator,
    message = '请求过于频繁，请稍后再试',
    scope,
  } = options

  // 启动后台 GC (单次)
  startGc()

  // 令牌补充速率: intervalMs 内补充 max 个令牌
  const refillRate = max / intervalMs // tokens per ms

  return async function rateLimitMiddleware(ctx: Context, next: Next): Promise<void> {
    const ip = getClientIp(ctx)
    const userKey = keyGenerator ? keyGenerator(ctx) : ''
    const scopeKey = scope || `${ctx.method}:${ctx.path}`
    const key = `${scopeKey}:${ip}${userKey ? `:${userKey}` : ''}`

    // 🔑 Redis 就绪: 固定窗口计数, 多实例共享配额
    const redis = getRedis()
    if (redis) {
      let decision: FixedWindowDecision | null = null
      try {
        decision = await checkFixedWindow(
          redis,
          `${config.redisKeyPrefix}rl:${key}`,
          max,
          intervalMs,
        )
      } catch (err) {
        warnRedisFallbackOnce(err)
      }

      if (decision) {
        if (!decision.allowed) {
          ctx.status = 429
          ctx.set('Retry-After', String(decision.retryAfterSec))
          ctx.body = {
            code: 429,
            message,
            data: undefined,
          }
          return
        }
        await next()
        return
      }
    }

    // 兜底: 进程内令牌桶
    const now = Date.now()
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { tokens: max, lastRefill: now }
      buckets.set(key, bucket)
    } else {
      // 补充令牌
      const elapsed = now - bucket.lastRefill
      const refilled = elapsed * refillRate
      bucket.tokens = Math.min(max, bucket.tokens + refilled)
      bucket.lastRefill = now
    }

    if (bucket.tokens < 1) {
      // 命中限流
      const retryAfterSec = Math.ceil((1 - bucket.tokens) / refillRate / 1000)
      ctx.status = 429
      ctx.set('Retry-After', String(Math.max(1, retryAfterSec)))
      ctx.body = {
        code: 429,
        message,
        data: undefined,
      }
      return
    }

    // 消耗 1 个令牌
    bucket.tokens -= 1

    await next()
  }
}

/** 全局默认限流: 每个 IP 每分钟 100 次 */
export const globalRateLimit = rateLimit({
  max: 100,
  intervalMs: 60_000,
  scope: 'global',
  message: '请求过于频繁，请稍后再试',
})

/** 登录接口限流: 每个 IP 每分钟 5 次 (防爆破) */
export const loginRateLimit = rateLimit({
  max: 5,
  intervalMs: 60_000,
  scope: 'login',
  message: '登录尝试过于频繁，请 1 分钟后再试',
})

/** 注册接口限流: 每个 IP 每分钟 3 次 */
export const registerRateLimit = rateLimit({
  max: 3,
  intervalMs: 60_000,
  scope: 'register',
  message: '注册请求过于频繁，请稍后再试',
})

/** Token 刷新接口限流: 每个 IP 每分钟 10 次 */
export const refreshRateLimit = rateLimit({
  max: 10,
  intervalMs: 60_000,
  scope: 'refresh',
  message: 'Token 刷新过于频繁，请稍后再试',
})

/** 公开分享访问/取数限流: 每个 IP 每分钟 80 次 (防枚举拖库, 同时容纳多图表看板) */
export const shareRateLimit = rateLimit({
  max: 80,
  intervalMs: 60_000,
  scope: 'share',
  message: '分享访问过于频繁，请稍后再试',
})

/** 公开分享密码校验限流: 每个 IP 每分钟 8 次 (防口令爆破) */
export const sharePasswordRateLimit = rateLimit({
  max: 8,
  intervalMs: 60_000,
  scope: 'share-password',
  message: '密码尝试过于频繁，请 1 分钟后再试',
})
