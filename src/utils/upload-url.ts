/**
 * ============================================================================
 * 上传文件签名 URL
 * ============================================================================
 * - 访问地址形如 /uploads/<相对路径>?exp=<秒级时间戳>&sig=<HMAC-SHA256>
 * - 兼容 ASSET_BASE_URL 前缀; 对已签名 URL 重新签名时会剥离旧的 exp/sig
 * - 支持递归签名看板 layout / 组件 config 中遗留的 /uploads 地址
 * ============================================================================
 */

import { createHmac, timingSafeEqual } from 'crypto'
import { config } from '../config'

const UPLOAD_PREFIX = '/uploads/'
/** 签名上下文前缀, 区分其他 HMAC 用途 */
const SIGN_CONTEXT = 'bi-upload-v1'
const MAX_WALK_DEPTH = 50

interface UploadUrlParts {
  relative: string
  base: string
}

/**
 * 解析 /uploads 地址:
 * - 仅接受相对路径或 ASSET_BASE_URL 前缀的地址, 避免给外链追加无效签名
 * - 返回去掉 query/hash 后的相对路径, 以及需要保留的基址
 * - 相对路径按 ASSET_BASE_URL 拼接 (为空则保持相对地址)
 */
function parseUploadUrl(value: string): UploadUrlParts | null {
  let relative: string
  let base = ''

  if (value.startsWith(UPLOAD_PREFIX)) {
    relative = value.slice(UPLOAD_PREFIX.length)
    base = config.assetBaseUrl
  } else if (config.assetBaseUrl && value.startsWith(`${config.assetBaseUrl}${UPLOAD_PREFIX}`)) {
    base = config.assetBaseUrl
    relative = value.slice(config.assetBaseUrl.length + UPLOAD_PREFIX.length)
  } else {
    return null
  }

  const queryIndex = relative.search(/[?#]/)
  if (queryIndex >= 0) relative = relative.slice(0, queryIndex)
  if (!relative) return null
  return { relative, base }
}

function computeSignature(relative: string, exp: number): string {
  return createHmac('sha256', config.uploadSignSecret)
    .update(`${SIGN_CONTEXT}\n${relative}\n${exp}`)
    .digest('hex')
}

/**
 * 为上传文件地址生成带过期时间的签名 URL。
 * 非 /uploads 地址 (外链、data URL 等) 原样返回。
 */
export function signUploadUrl(
  value: string | null | undefined,
  ttlSeconds: number = config.uploadSignTtl,
): string | null | undefined {
  if (!value) return value
  const parts = parseUploadUrl(value)
  if (!parts) return value

  const ttl = Math.max(60, Math.floor(ttlSeconds))
  const exp = Math.floor(Date.now() / 1000) + ttl
  const sig = computeSignature(parts.relative, exp)
  return `${parts.base}${UPLOAD_PREFIX}${parts.relative}?exp=${exp}&sig=${sig}`
}

/**
 * 校验上传文件签名 (供 /uploads 静态服务中间件使用)。
 * 校验失败返回 false, 调用方应返回 403。
 */
export function verifyUploadSignature(
  relative: string,
  expRaw: string | null | undefined,
  sigRaw: string | null | undefined,
): boolean {
  if (!relative || !expRaw || !sigRaw) return false
  if (!/^\d{1,12}$/.test(expRaw)) return false
  if (!/^[a-f0-9]{64}$/i.test(sigRaw)) return false

  const exp = Number(expRaw)
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false

  const expected = Buffer.from(computeSignature(relative, exp), 'hex')
  const actual = Buffer.from(sigRaw.toLowerCase(), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/**
 * 递归签名对象中所有 /uploads 地址 (仅处理普通对象/数组, 跳过 Date/Buffer)。
 * 返回原对象 (原地修改), 便于直接在 service 返回值上使用。
 */
export function signUploadUrlsDeep<T>(value: T): T {
  const seen = new WeakSet<object>()

  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      if (!node.includes(UPLOAD_PREFIX)) return node
      return signUploadUrl(node) ?? node
    }
    if (!node || typeof node !== 'object' || depth > MAX_WALK_DEPTH) return node
    if (node instanceof Date || Buffer.isBuffer(node)) return node

    const proto = Object.getPrototypeOf(node)
    const isArray = Array.isArray(node)
    if (!isArray && proto !== Object.prototype && proto !== null) return node
    if (seen.has(node)) return node
    seen.add(node)

    if (isArray) {
      const arr = node as unknown[]
      for (let i = 0; i < arr.length; i++) arr[i] = walk(arr[i], depth + 1)
      return arr
    }

    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) {
      record[key] = walk(record[key], depth + 1)
    }
    return record
  }

  return walk(value, 0) as T
}

/** 对带 layout 字段的对象签名 (看板/模板/版本快照通用) */
export function signLayoutUploads<T extends { layout?: unknown }>(value: T): T {
  if (value && 'layout' in value) value.layout = signUploadUrlsDeep(value.layout)
  return value
}
