/**
 * 元数据缓存单测: 命中、TTL 过期、按数据集/数据源前缀失效、undefined 不缓存。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cachedMetadata,
  datasetMetaPrefix,
  datasourceMetaPrefix,
  invalidateDatasetMetadata,
  invalidateDatasourceMetadata,
  invalidateMetadataByPrefix,
  metadataCacheSize,
  resetMetadataCacheForTest,
} from '../src/utils/metadata-cache'

afterEach(() => {
  resetMetadataCacheForTest()
  vi.useRealTimers()
})

describe('cachedMetadata', () => {
  it('命中后不再执行 loader', async () => {
    const loader = vi.fn(async () => ({ value: 1 }))
    const first = await cachedMetadata('meta:test:1', loader)
    const second = await cachedMetadata('meta:test:1', loader)

    expect(loader).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
    expect(metadataCacheSize()).toBe(1)
  })

  it('TTL 过期后重新加载', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    const loader = vi.fn(async () => 'v1')
    await cachedMetadata('meta:test:ttl', loader, 60_000)
    expect(loader).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(59_000)
    expect(await cachedMetadata('meta:test:ttl', loader, 60_000)).toBe('v1')
    expect(loader).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2_000)
    loader.mockResolvedValueOnce('v2')
    expect(await cachedMetadata('meta:test:ttl', loader, 60_000)).toBe('v2')
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('loader 返回 undefined 时不写入缓存', async () => {
    const loader = vi.fn(async () => undefined as unknown as string)
    await cachedMetadata('meta:test:undefined', loader)
    await cachedMetadata('meta:test:undefined', loader)
    expect(loader).toHaveBeenCalledTimes(2)
    expect(metadataCacheSize()).toBe(0)
  })
})

describe('缓存失效', () => {
  it('按数据集前缀清理, 不影响其它数据集/数据源', async () => {
    await cachedMetadata(`${datasetMetaPrefix(1, 10)}row`, async () => 'ds10')
    await cachedMetadata(`${datasetMetaPrefix(1, 11)}row`, async () => 'ds11')
    await cachedMetadata(`${datasourceMetaPrefix(1, 10)}schema`, async () => 'src10')

    expect(invalidateDatasetMetadata(1, 10)).toBe(1)
    expect(metadataCacheSize()).toBe(2)
  })

  it('按数据源前缀清理', async () => {
    await cachedMetadata(`${datasourceMetaPrefix(1, 10)}tables`, async () => ['a'])
    await cachedMetadata(`${datasourceMetaPrefix(1, 10)}schema`, async () => ({}))

    expect(invalidateDatasourceMetadata(1, 10)).toBe(2)
    expect(metadataCacheSize()).toBe(0)
  })

  it('不存在的 key 前缀返回 0', () => {
    expect(invalidateMetadataByPrefix('meta:none:')).toBe(0)
  })
})
