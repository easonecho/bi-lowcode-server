/**
 * ============================================================================
 * 认证 Cookie 工具
 * ============================================================================
 * - refresh token 通过 HttpOnly Cookie 下发, JS 无法读取, 降低 XSS 窃取风险
 * - CSRF 防护采用双提交方案: 非 HttpOnly 的 bi_csrf Cookie + X-CSRF-Token 请求头
 * - 仅当 refresh 来自 Cookie 时才校验 CSRF (body 传 refreshToken 的旧客户端不受影响)
 * ============================================================================
 */

import crypto from 'crypto'
import type { Context } from 'koa'
import { config } from '../config'

/** refresh token Cookie 名 (HttpOnly) */
export const REFRESH_COOKIE = 'bi_refresh'
/** CSRF 双提交 Cookie 名 (前端可读) */
export const CSRF_COOKIE = 'bi_csrf'
/** CSRF 请求头名 */
export const CSRF_HEADER = 'x-csrf-token'
/** refresh Cookie 仅对认证接口可见, 减少暴露面 */
const REFRESH_COOKIE_PATH = '/api/auth'
/** CSRF Cookie 需要全局可读 (前端任意请求都要注入头) */
const CSRF_COOKIE_PATH = '/'

/** 生成随机 CSRF 令牌 */
export function generateCsrfToken(): string {
  return crypto.randomBytes(24).toString('hex')
}

/** 常量时间比较, 避免时序侧信道 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

/** 读取 refresh token Cookie */
export function getRefreshCookie(ctx: Context): string | undefined {
  return ctx.cookies.get(REFRESH_COOKIE) || undefined
}

/** 读取 CSRF Cookie */
export function getCsrfCookie(ctx: Context): string | undefined {
  return ctx.cookies.get(CSRF_COOKIE) || undefined
}

/**
 * 下发认证 Cookie (登录/注册/刷新成功后调用)
 * @param refreshToken refresh token (HttpOnly)
 * @param csrfToken CSRF 双提交令牌 (非 HttpOnly)
 */
export function setAuthCookies(ctx: Context, refreshToken: string, csrfToken: string): void {
  ctx.cookies.set(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: config.refreshCookieMaxAgeMs,
    overwrite: true,
  })
  ctx.cookies.set(CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: CSRF_COOKIE_PATH,
    maxAge: config.refreshCookieMaxAgeMs,
    overwrite: true,
  })
}

/** 清除认证 Cookie (登出/刷新失败时调用) */
export function clearAuthCookies(ctx: Context): void {
  ctx.cookies.set(REFRESH_COOKIE, '', {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: -1,
    overwrite: true,
  })
  ctx.cookies.set(CSRF_COOKIE, '', {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: CSRF_COOKIE_PATH,
    maxAge: -1,
    overwrite: true,
  })
}

/**
 * 校验 CSRF 双提交: 请求头 X-CSRF-Token 必须与 bi_csrf Cookie 一致
 * 缺任一或长度不一致均视为失败
 */
export function verifyCsrf(ctx: Context): boolean {
  const cookieToken = getCsrfCookie(ctx)
  const headerToken = ctx.get(CSRF_HEADER)
  if (!cookieToken || !headerToken) return false
  return safeEqual(cookieToken, headerToken)
}
