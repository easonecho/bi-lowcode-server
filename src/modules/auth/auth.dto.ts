/**
 * ============================================================================
 * BI 低代码平台 - 认证模块 DTO (zod schema 定义)
 * ============================================================================
 * 定义登录/注册接口的请求参数校验规则
 * ============================================================================
 */

import { z } from 'zod'

/**
 * 登录参数 schema
 * Body: { username, password, tenantCode? }
 * tenantCode 用于多租户场景定位用户名所在租户; 单租户部署可省略
 */
export const loginSchema = z.object({
  body: z.object({
    username: z.string().min(1, '用户名不能为空'),
    password: z.string().min(1, '密码不能为空'),
    tenantCode: z.string().max(50).optional(),
  }),
})

/**
 * 注册参数 schema
 * Body: { username, password, email?, phone?, nickname?, tenantCode? }
 */
export const registerSchema = z.object({
  body: z.object({
    username: z.string().min(2, '用户名至少 2 个字符').max(50, '用户名最多 50 个字符'),
    password: z.string().min(6, '密码至少 6 位').max(50, '密码最多 50 个字符'),
    email: z.string().email('邮箱格式不正确').optional(),
    phone: z.string().optional(),
    nickname: z.string().optional(),
    tenantCode: z.string().max(50).optional(),
  }),
})

/**
 * 刷新 token 参数 schema
 * - 新版前端: refresh token 在 HttpOnly Cookie 中, body 可为空
 * - 旧客户端/服务端调用: 仍兼容 body.refreshToken
 */
export const refreshSchema = z.object({
  body: z
    .object({
      refreshToken: z.string().min(1).optional(),
    })
    .optional()
    .default({}),
})

/**
 * 登出请求 schema (可选, 前端传 refreshToken 以便服务端拉黑)
 */
export const logoutSchema = z.object({
  body: z.object({
    refreshToken: z.string().optional(),
  }),
})

/** 登录请求体类型 */
export type LoginInput = z.infer<typeof loginSchema>['body']
/** 注册请求体类型 */
export type RegisterInput = z.infer<typeof registerSchema>['body']
/** 刷新 token 请求体类型 */
export type RefreshInput = z.infer<typeof refreshSchema>['body']
/** 登出请求体类型 */
export type LogoutInput = z.infer<typeof logoutSchema>['body']
