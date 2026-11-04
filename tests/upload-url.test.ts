/**
 * 上传文件签名 URL 单测
 * 重点覆盖:
 *   1. 仅对 /uploads 地址签名 (外链 / data URL 原样返回)
 *   2. 签名格式、重新签名剥离旧参数
 *   3. 验签成功 / 篡改路径 / 篡改签名 / 过期 均能正确识别
 *   4. layout / config 深签可递归处理嵌套对象与数组, 且不破坏 Date
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { config } from '../src/config'
import {
  signLayoutUploads,
  signUploadUrl,
  signUploadUrlsDeep,
  verifyUploadSignature,
} from '../src/utils/upload-url'

const ORIGINAL_ASSET_BASE_URL = config.assetBaseUrl

/** 从签名 URL 中解析 exp / sig 参数 */
function parseSigned(url: string): { relative: string; exp: string; sig: string } {
  const parsed = new URL(url, 'http://localhost')
  const relative = parsed.pathname.replace(/^\/uploads\//, '')
  return {
    relative,
    exp: parsed.searchParams.get('exp') || '',
    sig: parsed.searchParams.get('sig') || '',
  }
}

afterEach(() => {
  config.assetBaseUrl = ORIGINAL_ASSET_BASE_URL
  vi.useRealTimers()
})

describe('signUploadUrl', () => {
  it('对空值与非 /uploads 地址原样返回', () => {
    expect(signUploadUrl(null)).toBeNull()
    expect(signUploadUrl(undefined)).toBeUndefined()
    expect(signUploadUrl('')).toBe('')
    expect(signUploadUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
    expect(signUploadUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')
    // 仅前缀相似但不是 /uploads/ 的地址不签名
    expect(signUploadUrl('/uploads')).toBe('/uploads')
  })

  it('相对 /uploads 地址生成 exp + sig 且可通过验签', () => {
    const url = signUploadUrl('/uploads/a.png') as string
    expect(url).toMatch(/^\/uploads\/a\.png\?exp=\d+&sig=[a-f0-9]{64}$/)
    const { relative, exp, sig } = parseSigned(url)
    expect(verifyUploadSignature(relative, exp, sig)).toBe(true)
  })

  it('重新签名会剥离旧的 exp/sig, 不产生重复参数', () => {
    const first = signUploadUrl('/uploads/a.png') as string
    const second = signUploadUrl(first) as string
    expect(second.match(/exp=/g)).toHaveLength(1)
    expect(second.match(/sig=/g)).toHaveLength(1)
    const { relative, exp, sig } = parseSigned(second)
    expect(verifyUploadSignature(relative, exp, sig)).toBe(true)
  })

  it('ASSET_BASE_URL 前缀地址会保留基址并签名', () => {
    config.assetBaseUrl = 'https://cdn.example.com'
    const url = signUploadUrl('/uploads/a.png') as string
    expect(url.startsWith('https://cdn.example.com/uploads/a.png?exp=')).toBe(true)
    const { relative, exp, sig } = parseSigned(url)
    expect(verifyUploadSignature(relative, exp, sig)).toBe(true)
  })
})

describe('verifyUploadSignature', () => {
  it('缺少 exp / sig 或格式非法时失败', () => {
    const url = signUploadUrl('/uploads/a.png') as string
    const { relative, exp, sig } = parseSigned(url)
    expect(verifyUploadSignature(relative, '', sig)).toBe(false)
    expect(verifyUploadSignature(relative, exp, '')).toBe(false)
    expect(verifyUploadSignature(relative, 'abc', sig)).toBe(false)
    expect(verifyUploadSignature(relative, exp, 'not-hex')).toBe(false)
  })

  it('路径被篡改后失败', () => {
    const url = signUploadUrl('/uploads/a.png') as string
    const { exp, sig } = parseSigned(url)
    expect(verifyUploadSignature('b.png', exp, sig)).toBe(false)
    expect(verifyUploadSignature('dir/a.png', exp, sig)).toBe(false)
  })

  it('签名被篡改后失败', () => {
    const url = signUploadUrl('/uploads/a.png') as string
    const { relative, exp, sig } = parseSigned(url)
    const tampered = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1)
    expect(verifyUploadSignature(relative, exp, tampered)).toBe(false)
  })

  it('过期后失败', () => {
    const url = signUploadUrl('/uploads/a.png', 60) as string
    const { relative, exp, sig } = parseSigned(url)
    const realNow = Date.now()
    vi.useFakeTimers()
    vi.setSystemTime(realNow + 61_000)
    expect(verifyUploadSignature(relative, exp, sig)).toBe(false)
  })
})

describe('signUploadUrlsDeep', () => {
  it('递归签名嵌套对象 / 数组中的 /uploads 地址', () => {
    const layout = {
      components: [
        { props: { image: '/uploads/bg.png', link: 'https://example.com/a.png' } },
        { props: { images: ['/uploads/a.png', 'data:image/png;base64,AAAA'] } },
      ],
      keep: 123,
    }
    const out = signUploadUrlsDeep(layout)
    expect(out).toBe(layout)
    expect(out.keep).toBe(123)
    expect(out.components[0].props.link).toBe('https://example.com/a.png')
    expect(out.components[0].props.image).toMatch(/^\/uploads\/bg\.png\?exp=\d+&sig=[a-f0-9]{64}$/)
    expect(out.components[1].props.images[0]).toMatch(
      /^\/uploads\/a\.png\?exp=\d+&sig=[a-f0-9]{64}$/,
    )
    expect(out.components[1].props.images[1]).toBe('data:image/png;base64,AAAA')

    const { relative, exp, sig } = parseSigned(out.components[0].props.image)
    expect(verifyUploadSignature(relative, exp, sig)).toBe(true)
  })

  it('跳过 Date 等非普通对象', () => {
    const value = { createdAt: new Date(), background: '/uploads/bg.png' }
    const out = signUploadUrlsDeep(value)
    expect(out.createdAt).toBeInstanceOf(Date)
    expect(out.background).toMatch(/^\/uploads\/bg\.png\?exp=/)
  })
})

describe('signLayoutUploads', () => {
  it('仅签名 layout 字段', () => {
    const item = { id: 1, layout: { cover: '/uploads/cover.png' }, other: '/uploads/x.png' }
    const out = signLayoutUploads(item)
    expect(out.layout.cover).toMatch(/^\/uploads\/cover\.png\?exp=/)
    expect(out.other).toBe('/uploads/x.png')
  })
})
