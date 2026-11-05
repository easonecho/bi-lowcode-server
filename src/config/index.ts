/**
 * ============================================================================
 * BI 低代码平台 - 环境配置 (P0 安全修复)
 * ============================================================================
 * 移除所有硬编码的密钥默认值, 启动时强制校验
 * 参考 jvs 的多环境配置 + 启动校验思想
 * ============================================================================
 */

import dotenv from 'dotenv'

dotenv.config()

/** 读取环境变量, 无默认值 (敏感配置必须显式提供) */
function required(key: string): string {
  const value = process.env[key]
  if (!value) {
    throw new Error(`[启动失败] 环境变量 ${key} 未设置, 请检查 .env 文件`)
  }
  return value
}

/** 读取环境变量, 有默认值 (非敏感配置) */
function optional(key: string, defaultValue: string): string {
  return process.env[key] || defaultValue
}

export const config = {
  // 服务配置
  port: parseInt(optional('PORT', '3000'), 10),
  nodeEnv: optional('NODE_ENV', 'development'),
  isDev: optional('NODE_ENV', 'development') === 'development',

  // 数据库配置 (P0 修复: 移除硬编码密码)
  databaseUrl: required('DATABASE_URL'),

  // JWT 配置
  jwtSecret: required('JWT_SECRET'),
  jwtExpiresIn: optional('JWT_EXPIRES_IN', '15m'), // access token 15 分钟
  jwtRefreshSecret: optional('JWT_REFRESH_SECRET', `${required('JWT_SECRET')}-refresh`),
  jwtRefreshExpiresIn: optional('JWT_REFRESH_EXPIRES_IN', '7d'),

  // 数据源密码加密密钥 (P0 新增: AES-256-GCM)
  cryptoKey: required('CRYPTO_KEY'),

  // 跨域配置 (P0 修复: 不允许 *, 必须显式配置)
  corsOrigin: required('CORS_ORIGIN'),

  // 日志级别
  logLevel: optional('LOG_LEVEL', 'info'),

  // 指标端点开关 (GET /metrics, 默认开启)
  metricsEnabled: optional('METRICS_ENABLED', 'true').trim().toLowerCase() !== 'false',
  // 指标端点访问令牌: 生产环境必须配置, 支持 Bearer / ?token=
  metricsToken: optional('METRICS_TOKEN', '').trim(),

  // Redis 配置 (可选): 为空则限流/缓存/调度锁使用进程内实现
  redisUrl: optional('REDIS_URL', '').trim(),
  redisKeyPrefix: optional('REDIS_KEY_PREFIX', 'bi:').trim() || 'bi:',

  // 认证 Cookie 配置
  // Secure 默认随 NODE_ENV: 生产环境强制 HTTPS; 本地 http 调试需显式 COOKIE_SECURE=false
  cookieSecure:
    optional('COOKIE_SECURE', '').trim() !== ''
      ? optional('COOKIE_SECURE', '').trim().toLowerCase() === 'true'
      : optional('NODE_ENV', 'development') === 'production',
  // SameSite: 同站前后端用 lax; 跨站部署需 none (浏览器同时要求 Secure)
  cookieSameSite: ((): 'lax' | 'strict' | 'none' => {
    const raw = optional('COOKIE_SAME_SITE', 'lax').trim().toLowerCase()
    if (raw === 'strict' || raw === 'none') return raw
    return 'lax'
  })(),
  // refresh Cookie 有效期 (默认 7 天, 与 refresh token 默认有效期一致)
  refreshCookieMaxAgeMs: parseInt(optional('REFRESH_COOKIE_MAX_AGE_MS', '604800000'), 10),

  // 注册开关: 生产环境默认关闭, 避免公开注册绕过管理员审批
  allowRegistration:
    optional(
      'ALLOW_REGISTRATION',
      optional('NODE_ENV', 'development') === 'production' ? 'false' : 'true',
    )
      .trim()
      .toLowerCase() === 'true',

  // 登录失败锁定 (按 用户名+客户端IP 计数, 防止恶意锁死他人账号)
  loginMaxFailures: Math.max(1, parseInt(optional('LOGIN_MAX_FAILURES', '5'), 10) || 5),
  loginFailureWindowMs: Math.max(
    1_000,
    parseInt(optional('LOGIN_FAILURE_WINDOW_MS', String(15 * 60 * 1000)), 10) || 15 * 60 * 1000,
  ),
  loginLockMs: Math.max(
    1_000,
    parseInt(optional('LOGIN_LOCK_MS', String(15 * 60 * 1000)), 10) || 15 * 60 * 1000,
  ),

  // tokenVersion 缓存 TTL: 越小踢人生效越快, 数据库压力越大
  authVersionTtlMs: Math.max(
    1_000,
    parseInt(optional('AUTH_VERSION_TTL_MS', '30000'), 10) || 30_000,
  ),

  // 角色权限缓存 TTL (权限变更后主动失效, 此值只作兜底)
  rolePermissionTtlMs: Math.max(
    1_000,
    parseInt(optional('ROLE_PERMISSION_TTL_MS', '60000'), 10) || 60_000,
  ),

  // 元数据缓存 TTL (数据集/数据源结构、行/列权限规则等; 变更时主动失效)
  metadataCacheTtlMs: Math.max(
    1_000,
    parseInt(optional('METADATA_CACHE_TTL_MS', '60000'), 10) || 60_000,
  ),

  // 外部数据源 Adapter/连接池缓存上限 (超出按 LRU 释放)
  dbPoolMaxPools: Math.max(1, parseInt(optional('DB_POOL_MAX_POOLS', '20'), 10) || 20),

  // 外部数据源慢查询阈值 (毫秒), 超过后记录 warn 日志便于定位慢 SQL; 0=关闭
  slowQueryMs: (() => {
    const n = parseInt(optional('SLOW_QUERY_MS', '500'), 10)
    return Number.isFinite(n) ? Math.max(0, n) : 500
  })(),

  // 上传文件签名 URL (/uploads/* 需携带 exp + sig 才能访问)
  // 默认由 JWT_SECRET 派生, 生产环境可单独配置; TTL 限制在 5 分钟 ~ 7 天
  uploadSignSecret: optional('UPLOAD_SIGN_SECRET', `${required('JWT_SECRET')}:upload`),
  uploadSignTtl: (() => {
    const n = parseInt(optional('UPLOAD_SIGN_TTL', String(24 * 60 * 60)), 10)
    if (!Number.isFinite(n)) return 24 * 60 * 60
    return Math.min(7 * 24 * 60 * 60, Math.max(5 * 60, n))
  })(),
  // 素材公共访问基址 (为空时返回 /uploads/... 相对地址)
  assetBaseUrl: optional('ASSET_BASE_URL', '').trim().replace(/\/+$/, ''),
}

export type Config = typeof config

/**
 * 解析 CORS 白名单 (支持逗号分隔)
 */
export function getCorsOrigins(): string[] {
  return config.corsOrigin
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}
