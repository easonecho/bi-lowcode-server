import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  isForbiddenIPv4,
  isForbiddenIPv6,
  isForbiddenHostname,
  isForbiddenAddressSync,
  assertSafeDbHost,
  assertSafeDbHostSync,
  clearHostGuardCache,
} from '../src/utils/network-guard'

describe('isForbiddenIPv4', () => {
  it('识别内网/保留/链路本地网段', () => {
    expect(isForbiddenIPv4('127.0.0.1')).toBe(true) // 环回
    expect(isForbiddenIPv4('10.1.2.3')).toBe(true) // 私网
    expect(isForbiddenIPv4('172.16.0.1')).toBe(true) // 私网下界
    expect(isForbiddenIPv4('172.31.255.255')).toBe(true) // 私网上界
    expect(isForbiddenIPv4('192.168.1.1')).toBe(true) // 私网
    expect(isForbiddenIPv4('169.254.169.254')).toBe(true) // 云 metadata
    expect(isForbiddenIPv4('0.1.2.3')).toBe(true) // 本网络
    expect(isForbiddenIPv4('100.64.0.1')).toBe(true) // CGNAT
    expect(isForbiddenIPv4('224.0.0.1')).toBe(true) // 组播
    expect(isForbiddenIPv4('255.255.255.255')).toBe(true) // 广播
  })

  it('放行公网地址与非 IP 字符串', () => {
    expect(isForbiddenIPv4('8.8.8.8')).toBe(false)
    expect(isForbiddenIPv4('172.32.0.1')).toBe(false) // 172.16/12 之外
    expect(isForbiddenIPv4('100.128.0.1')).toBe(false) // CGNAT 之外
    expect(isForbiddenIPv4('999.1.1.1')).toBe(false) // 非法格式
    expect(isForbiddenIPv4('example.com')).toBe(false)
  })
})

describe('isForbiddenIPv6', () => {
  it('识别环回/ULA/链路本地/映射地址', () => {
    expect(isForbiddenIPv6('::1')).toBe(true)
    expect(isForbiddenIPv6('fe80::1')).toBe(true)
    expect(isForbiddenIPv6('fd00::1')).toBe(true)
    expect(isForbiddenIPv6('::ffff:10.0.0.1')).toBe(true) // IPv4 映射私网
    expect(isForbiddenIPv6('[::1]')).toBe(true) // 带方括号
  })

  it('识别完整展开与边界形式, 不可被展开写法绕过', () => {
    expect(isForbiddenIPv6('0:0:0:0:0:0:0:0')).toBe(true) // :: 展开
    expect(isForbiddenIPv6('0:0:0:0:0:0:0:1')).toBe(true) // ::1 展开
    expect(isForbiddenIPv6('FE80::1')).toBe(true) // 大写
    expect(isForbiddenIPv6('febf::1')).toBe(true) // fe80::/10 上界
    expect(isForbiddenIPv6('fe80::1%eth0')).toBe(true) // zone id
    expect(isForbiddenIPv6('fdff::1')).toBe(true) // ULA 上界
    expect(isForbiddenIPv6('0:0:0:0:0:ffff:7f00:1')).toBe(true) // ::ffff:127.0.0.1 展开
    expect(isForbiddenIPv6('0:0:0:0:0:ffff:a9fe:a9fe')).toBe(true) // 169.254.169.254 映射
    expect(isForbiddenIPv6('::7f00:1')).toBe(true) // IPv4-compatible 环回
  })

  it('放行公网 IPv6', () => {
    expect(isForbiddenIPv6('2001:db8::1')).toBe(false)
    expect(isForbiddenIPv6('2400:cb00::1')).toBe(false)
    expect(isForbiddenIPv6('::ffff:8.8.8.8')).toBe(false) // 映射公网
    expect(isForbiddenIPv6('0:0:0:0:0:ffff:808:808')).toBe(false) // 8.8.8.8 映射展开
    expect(isForbiddenIPv6('fe00::1')).toBe(false) // fe80::/10 之外
    expect(isForbiddenIPv6('1::2::3')).toBe(false) // 非法格式
  })
})

describe('isForbiddenHostname', () => {
  it('识别环回/元数据主机名', () => {
    expect(isForbiddenHostname('localhost')).toBe(true)
    expect(isForbiddenHostname('db.localhost')).toBe(true)
    expect(isForbiddenHostname('metadata.google.internal')).toBe(true)
    expect(isForbiddenHostname('metadata')).toBe(true)
    expect(isForbiddenHostname('')).toBe(true)
  })

  it('放行普通域名', () => {
    expect(isForbiddenHostname('db.example.com')).toBe(false)
    expect(isForbiddenHostname('mysql.internal.corp')).toBe(false)
  })
})

describe('isForbiddenAddressSync', () => {
  it('IP 与危险主机名拒绝, 普通域名放行 (同步层不做 DNS)', () => {
    expect(isForbiddenAddressSync('127.0.0.1')).toBe(true)
    expect(isForbiddenAddressSync('localhost')).toBe(true)
    expect(isForbiddenAddressSync('db.example.com')).toBe(false)
  })
})

describe('assertSafeDbHostSync', () => {
  beforeEach(() => {
    clearHostGuardCache()
    vi.unstubAllEnvs()
  })

  it('开发环境放行内网', () => {
    vi.stubEnv('NODE_ENV', 'development')
    expect(() => assertSafeDbHostSync('127.0.0.1')).not.toThrow()
  })

  it('生产环境拒绝内网 IP', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ALLOW_PRIVATE_DB_HOSTS', '')
    expect(() => assertSafeDbHostSync('127.0.0.1')).toThrow()
    expect(() => assertSafeDbHostSync('192.168.1.10')).toThrow()
  })

  it('生产环境 ALLOW_PRIVATE_DB_HOSTS=true 显式放行', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ALLOW_PRIVATE_DB_HOSTS', 'true')
    expect(() => assertSafeDbHostSync('127.0.0.1')).not.toThrow()
  })
})

describe('assertSafeDbHost (异步完整校验)', () => {
  beforeEach(() => {
    clearHostGuardCache()
    vi.unstubAllEnvs()
  })

  it('开发环境放行任意地址', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    await expect(assertSafeDbHost('127.0.0.1')).resolves.toBeUndefined()
    await expect(assertSafeDbHost('localhost')).resolves.toBeUndefined()
  })

  it('生产环境拒绝内网 IP 与环回主机名 (不触发 DNS)', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ALLOW_PRIVATE_DB_HOSTS', '')
    await expect(assertSafeDbHost('127.0.0.1')).rejects.toThrow()
    await expect(assertSafeDbHost('169.254.169.254')).rejects.toThrow()
    await expect(assertSafeDbHost('localhost')).rejects.toThrow()
    await expect(assertSafeDbHost('metadata.google.internal')).rejects.toThrow()
  })

  it('生产环境放行公网 IP (字面判定, 不触发 DNS)', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ALLOW_PRIVATE_DB_HOSTS', '')
    await expect(assertSafeDbHost('8.8.8.8')).resolves.toBeUndefined()
  })

  it('生产环境拒绝解析到内网地址的域名', async () => {
    // 注: DNS Rebinding 粗防护路径依赖真实/模拟 DNS, 集成环境覆盖, 此处不重复
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ALLOW_PRIVATE_DB_HOSTS', '')
    // DNS 解析失败时 fail-closed: 使用必然解析失败的无效域名
    await expect(assertSafeDbHost('definitely-not-a-real-host-abcxyz.invalid')).rejects.toThrow()
  })

  it('空 host 交由上层 zod 校验, 不抛错', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    await expect(assertSafeDbHost('')).resolves.toBeUndefined()
  })
})
