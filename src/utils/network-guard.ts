/**
 * ============================================================================
 * BI 低代码平台 - 数据库主机安全校验 (SSRF 防护)
 * ============================================================================
 * 背景:
 *   数据源功能允许用户配置任意 host:port 并由服务端发起出站连接。
 *   若不限制, 攻击者可配置 127.0.0.1 / 169.254.169.254(云元数据) 等地址,
 *   借助服务端探测内网拓扑或窃取云凭证 (SSRF 攻击面)。
 *
 * 策略:
 *   - 拒绝 localhost / *.localhost / 云 metadata 等危险主机名
 *   - 拒绝 内网/保留/链路本地 IP (IPv4 + IPv6, 含 ::ffff: 映射形式)
 *   - 域名先 dns.lookup 解析出全部地址再逐一校验
 *   - 开发环境 (NODE_ENV !== 'production') 默认放行内网; 生产环境 fail-closed
 *   - ALLOW_PRIVATE_DB_HOSTS=true 可显式放行内网 (自托管内网数据库场景)
 *   - DNS 解析失败时 fail-closed (无法确认目标安全则拒绝)
 *   - 校验结果缓存 5 分钟, 避免查询路径反复 DNS
 * ============================================================================
 */

import dns from 'node:dns/promises'
import net from 'node:net'
import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'

/** 校验结果缓存 TTL (毫秒) */
const CACHE_TTL = 5 * 60 * 1000

interface GuardCacheEntry {
  ok: boolean
  detail?: string
  expiresAt: number
}
const cache = new Map<string, GuardCacheEntry>()

/** 是否允许连接内网地址 (开发环境默认放行) */
export function privateHostsAllowed(): boolean {
  return process.env.ALLOW_PRIVATE_DB_HOSTS === 'true' || process.env.NODE_ENV !== 'production'
}

/** IPv4 是否属于内网/保留/链路本地/组播网段 */
export function isForbiddenIPv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  // 非法 IPv4 格式 (段值 > 255) 不是内网地址, 交由上游 net.isIP/DNS 路径兜底
  if (parts.some((p) => p > 255)) return false
  const a = parts[0]
  const b = parts[1]
  return (
    a === 0 || // 0.0.0.0/8 本网络
    a === 10 || // 10/8 私网
    a === 127 || // 127/8 环回
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 运营商级 NAT
    (a === 169 && b === 254) || // 169.254/16 链路本地 (含云 metadata 169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12 私网
    (a === 192 && b === 168) || // 192.168/16 私网
    a >= 224 // 224/4 组播 + 240/4 保留 + 广播
  )
}

/** IPv6 是否属于环回/ULA/链路本地 (含 IPv4 映射地址) */
export function isForbiddenIPv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '')
  if (ip === '::' || ip === '::1') return true
  if (ip.startsWith('fe80')) return true // 链路本地 fe80::/10
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true // ULA fc00::/7
  // IPv4 映射: ::ffff:10.0.0.1 (点分形式)
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (mapped) return isForbiddenIPv4(mapped[1])
  // IPv4 映射十六进制形式: ::ffff:aabb:ccdd
  if (ip.startsWith('::ffff:')) {
    const parts = ip.slice(7).split(':')
    if (parts.length === 2) {
      const hi = parseInt(parts[0], 16)
      const lo = parseInt(parts[1], 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isForbiddenIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
      }
    }
  }
  return false
}

/** 危险主机名 (环回/云元数据) */
export function isForbiddenHostname(host: string): boolean {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  if (h === 'metadata.google.internal' || h === 'metadata') return true
  return false
}

/** 字面地址判定 (IP 直接检查, 域名只查黑名单, 不做 DNS) */
export function isForbiddenAddressSync(rawHost: string): boolean {
  const host = String(rawHost || '')
    .trim()
    .replace(/^\[|\]$/g, '')
  if (isForbiddenHostname(host)) return true
  if (isForbiddenIPv4(host)) return true
  if (host.includes(':')) return isForbiddenIPv6(host)
  return false
}

function hostRejected(host: string, detail?: string): BizException {
  const hint = privateHostsAllowed()
    ? ''
    : ' 如确需连接内网数据库, 请设置环境变量 ALLOW_PRIVATE_DB_HOSTS=true'
  return new BizException(
    ErrorCode.DATASOURCE_HOST_FORBIDDEN,
    `数据源主机「${host}」被安全策略拒绝${detail ? ` (${detail})` : ''}: 服务端禁止连接内网/保留地址以防 SSRF。${hint}`,
  )
}

/**
 * 同步版校验 (不含 DNS): 用于同步出口 (如 getAdapter) 的纵深防御
 */
export function assertSafeDbHostSync(rawHost: string): void {
  if (privateHostsAllowed()) return
  const host = String(rawHost || '').trim()
  if (host && isForbiddenAddressSync(host)) {
    throw hostRejected(host, '环回/内网地址')
  }
}

/**
 * 异步完整校验 (含 DNS 解析): 用于所有出站连接入口
 * - 开发环境 / ALLOW_PRIVATE_DB_HOSTS=true 时放行任意地址
 * - 结果按 host 缓存 5 分钟
 */
export async function assertSafeDbHost(rawHost: string): Promise<void> {
  const host = String(rawHost || '').trim()
  if (!host) return // 空值交给 zod 必填校验

  if (privateHostsAllowed()) return

  const cached = cache.get(host)
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.ok) return
    throw hostRejected(host, cached.detail)
  }

  let ok = true
  let detail: string | undefined

  try {
    if (isForbiddenHostname(host)) {
      ok = false
      detail = '环回/元数据主机名'
    } else if (isForbiddenIPv4(host)) {
      ok = false
      detail = '内网/保留 IPv4 地址'
    } else if (host.includes(':') && isForbiddenIPv6(host)) {
      ok = false
      detail = '环回/内网 IPv6 地址'
    } else if (!net.isIP(host)) {
      // 域名: 解析出全部地址逐一校验, 防止域名指向内网 IP
      const addrs = await dns.lookup(host, { all: true, verbatim: true })
      const bad = addrs.find((a) =>
        a.family === 4 ? isForbiddenIPv4(a.address) : isForbiddenIPv6(a.address),
      )
      if (bad) {
        ok = false
        detail = `解析到受限地址 ${bad.address}`
      }
    }
  } catch (err) {
    // DNS 失败: fail-closed
    ok = false
    detail = `DNS 解析失败 (${err instanceof Error ? err.message : 'unknown'})`
  }

  cache.set(host, { ok, detail, expiresAt: Date.now() + CACHE_TTL })
  if (!ok) throw hostRejected(host, detail)
}

/** 清空校验缓存 (测试用) */
export function clearHostGuardCache(): void {
  cache.clear()
}
