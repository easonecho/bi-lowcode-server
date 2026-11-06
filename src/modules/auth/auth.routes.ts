/**
 * ============================================================================
 * BI 低代码平台 - 认证模块路由层 (Routes)
 * ============================================================================
 * 仅负责路由声明、参数校验、调用 service、返回响应
 * 不包含任何 prisma 调用或业务逻辑
 * ============================================================================
 */

import Router from '@koa/router'
import { config } from '../../config'
import { getClientIp } from '../../utils/ip'
import { ResponseUtil } from '../../utils/response'
import { JwtPayload } from '../../utils/jwt'
import { validate } from '../../middleware/validate'
import {
  loginSchema,
  registerSchema,
  refreshSchema,
  logoutSchema,
  type LoginInput,
  type RegisterInput,
  type RefreshInput,
} from './auth.dto'
import { authService } from './auth.service'
import { loginRateLimit, registerRateLimit, refreshRateLimit } from '../../middleware/rate-limit'
import { trackOnlineUser, removeOnlineUser } from '../../utils/online-tracker'
import {
  setAuthCookies,
  clearAuthCookies,
  getRefreshCookie,
  generateCsrfToken,
  verifyCsrf,
} from '../../utils/auth-cookies'
import { BizException } from '../../utils/biz-error'
import logger from '../../utils/logger'
import { recordLoginFailure } from '../../utils/metrics'

const router = new Router({ prefix: '/api/auth' })

/**
 * POST /api/auth/login
 * 用户登录接口 (公开接口, 无需认证)
 */
router.post('/login', loginRateLimit, validate(loginSchema), async (ctx) => {
  const input = ctx.request.body as LoginInput
  const result = await authService.login(input, getClientIp(ctx)).catch((err: any) => {
    const code = err?.code ?? 'unknown'
    recordLoginFailure(code)
    logger.warn(
      {
        module: 'auth',
        action: 'login',
        reason: err instanceof Error ? err.message : String(err),
        code,
        username: input.username,
        ip: getClientIp(ctx),
      },
      '登录失败',
    )
    throw err
  })
  // 登录成功后加入在线用户表 (P2-4)
  trackOnlineUser(
    {
      userId: result.user.id,
      username: result.user.username,
      nickname: result.user.nickname || undefined,
      roleId: result.user.roleId,
      tenantId: result.user.tenantId ?? 1,
      roleIds: result.user.roleIds,
    },
    getClientIp(ctx),
  )
  // 下发 HttpOnly refresh Cookie + CSRF 双提交 Cookie
  // 响应体仍返回 refreshToken 以兼容旧客户端/移动端; 新版前端不再持久化它
  setAuthCookies(ctx, result.refreshToken, generateCsrfToken())
  ctx.body = ResponseUtil.success(result, '登录成功')
})

/**
 * POST /api/auth/register
 * 用户注册接口 (公开接口, 无需认证)
 */
router.post('/register', registerRateLimit, validate(registerSchema), async (ctx) => {
  // 生产环境默认关闭自助注册: 避免公网任意人注册后直接进入系统
  // (企业版应由管理员在系统管理里开户; 需要开放时设置 ALLOW_REGISTRATION=true)
  if (!config.allowRegistration) {
    throw BizException.forbidden('自助注册已关闭，请联系管理员开通账号')
  }
  const result = await authService.register(ctx.request.body as RegisterInput)
  // 注册即视为登录, 也加入在线表
  trackOnlineUser(
    {
      userId: result.user.id,
      username: result.user.username,
      nickname: result.user.nickname || undefined,
      roleId: result.user.roleId,
      tenantId: result.user.tenantId ?? 1,
    },
    getClientIp(ctx),
  )
  setAuthCookies(ctx, result.refreshToken, generateCsrfToken())
  ctx.body = ResponseUtil.success(result, '注册成功')
})

/**
 * GET /api/auth/profile
 * 获取当前登录用户信息 (需 JWT 认证)
 */
router.get('/profile', async (ctx) => {
  const { userId } = ctx.state.user as JwtPayload
  const user = await authService.getProfile(userId)
  ctx.body = ResponseUtil.success(user)
})

/**
 * POST /api/auth/refresh
 * 用 refresh token 换取新的 token pair
 * - 优先使用 HttpOnly Cookie 中的 refresh token (新版前端), 此时强制 CSRF 双提交校验
 * - 回退到 body.refreshToken (旧客户端/移动端), body 凭据不会被浏览器自动携带, 无需 CSRF
 */
router.post('/refresh', refreshRateLimit, validate(refreshSchema), async (ctx) => {
  const body = (ctx.request.body || {}) as RefreshInput
  const cookieRefresh = getRefreshCookie(ctx)

  let refresh: string | undefined
  if (cookieRefresh) {
    if (!verifyCsrf(ctx)) {
      throw BizException.forbidden('CSRF 校验失败，请刷新页面后重试')
    }
    refresh = cookieRefresh
  } else {
    refresh = body.refreshToken
  }
  if (!refresh) {
    throw BizException.paramError('缺少 refreshToken')
  }

  let result
  try {
    result = await authService.refreshToken(refresh)
  } catch (err) {
    // Cookie 凭据失效: 立即清除, 避免前端反复静默刷新
    if (cookieRefresh) clearAuthCookies(ctx)
    throw err
  }

  // Token Rotation: 重新下发 refresh Cookie 与新的 CSRF 令牌
  setAuthCookies(ctx, result.refreshToken, generateCsrfToken())
  ctx.body = ResponseUtil.success(result, '刷新成功')
})

/**
 * POST /api/auth/logout
 * 登出: 把 access token + refresh token 加入黑名单 (双保险)
 * refresh token 优先取 Cookie, 回退请求体; 无论成败都清除认证 Cookie
 */
router.post('/logout', validate(logoutSchema), async (ctx) => {
  const authHeader = ctx.headers.authorization
  const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : undefined
  const body = (ctx.request.body || {}) as any
  authService.logout(accessToken, body.refreshToken || getRefreshCookie(ctx))
  clearAuthCookies(ctx)
  // 登出后从在线表移除 (P2-4)
  const payload = ctx.state.user as JwtPayload
  if (payload?.userId) {
    removeOnlineUser(payload.userId)
  }
  ctx.body = ResponseUtil.success(null, '登出成功')
})

export default router
