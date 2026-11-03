/**
 * ============================================================================
 * BI 低代码平台 - 客户端 IP 工具 (安全版)
 * ============================================================================
 * 从请求中获取客户端真实 IP, 带 受信代理白名单 校验。
 *
 * 安全策略:
 *   - 仅当请求直连来源 IP (ctx.ip) 在 TRUSTED_PROXIES 白名单内时,
 *     才信任 X-Forwarded-For / X-Real-IP 头, 防止客户端伪造。
 *   - 否则直接返回 ctx.ip (TCP 连接的对端地址)。
 *
 * 配置:
 *   环境变量 TRUSTED_PROXIES 为逗号分隔的 IP 列表, 如 "127.0.0.1,::1,10.0.0.0/8"
 *   未配置时默认仅信任本地回环 (127.0.0.1, ::1), 适配开发环境。
 * ============================================================================
 */
import type { Context } from 'koa'

const TRUSTED_PROXIES_RAW = process.env.TRUSTED_PROXIES || '127.0.0.1,::1'

// 解析白名单: 支持 IP 和 CIDR
const trustedSet = new Set<string>()
const trustedCidrs: { base: bigint; mask: bigint }[] = []
for (const raw of TRUSTED_PROXIES_RAW.split(',')
  .map((s) => s.trim())
  .filter(Boolean)) {
  if (raw.includes('/')) {
    // CIDR (IPv4 only for simplicity)
    const [ip, prefix] = raw.split('/')
    const base = ipv4ToBigInt(ip)
    const mask = prefix
      ? (BigInt(0xffffffff) << BigInt(32 - Number(prefix))) & BigInt(0xffffffff)
      : BigInt(0xffffffff)
    if (base !== null) trustedCidrs.push({ base: base & mask, mask })
  } else {
    trustedSet.add(normalizeIp(raw))
  }
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let result = BigInt(0)
  for (const p of parts) {
    const n = Number(p)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    result = (result << BigInt(8)) | BigInt(n)
  }
  return result
}

function isTrusted(ip: string): boolean {
  const normalized = normalizeIp(ip)
  if (trustedSet.has(normalized)) return true
  // IPv4 CIDR 匹配
  if (normalized.includes('.')) {
    const ipInt = ipv4ToBigInt(normalized)
    if (ipInt !== null) {
      for (const cidr of trustedCidrs) {
        if ((ipInt & cidr.mask) === cidr.base) return true
      }
    }
  }
  return false
}

/** 归一化 IP: 去除 IPv6 方括号、映射地址前缀 (::ffff:127.0.0.1 → 127.0.0.1) */
function normalizeIp(ip: string): string {
  let s = String(ip || '').trim()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  const lower = s.toLowerCase()
  if (lower.startsWith('::ffff:') && s.includes('.')) s = s.slice(7)
  return s
}

/**
 * 安全获取客户端 IP
 * 仅在受信代理白名单内时信任 X-Forwarded-For / X-Real-IP
 *
 * X-Forwarded-For 从右向左解析: 最右侧是「直连代理追加的地址」。
 * 取最左侧会允许客户端在请求头里预置伪造 IP，因此跳过受信代理后取第一个非受信地址。
 */
export function getClientIp(ctx: Context): string {
  const directIp = normalizeIp(ctx.ip) || ''
  // 只有直连 IP 在白名单内时, 才信任代理头
  if (isTrusted(directIp)) {
    const xff = ctx.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff) {
      const hops = xff
        .split(',')
        .map((s) => normalizeIp(s))
        .filter(Boolean)
      // 从右向左找第一个非受信代理地址 (真实客户端)
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isTrusted(hops[i])) return hops[i]
      }
      // 整条链都是受信代理: 最左侧仍是客户端入口
      if (hops.length > 0) return hops[0]
    }
    const xRealIp = ctx.headers['x-real-ip']
    if (typeof xRealIp === 'string' && xRealIp) {
      return normalizeIp(xRealIp)
    }
  }
  return directIp || 'unknown'
}
