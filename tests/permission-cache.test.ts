/**
 * 权限缓存维度与失效单测
 * 重点覆盖:
 *   1. 结果缓存 key 含用户 + 角色并集 (换角色后不会命中旧权限数据)
 *   2. 用户级缓存清理仅删除目标用户的普通/抽取/参数/角色维度 key
 *   3. 用户权限元数据 (rls / cols / distinct) 按用户清理
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  LruTtlCache,
  datasetQueryCache,
  invalidateUserDatasetCache,
  setDatasetCache,
} from '../src/utils/cache'
import {
  cachedMetadata,
  invalidateUserMetadata,
  metadataCacheSize,
  resetMetadataCacheForTest,
} from '../src/utils/metadata-cache'
import { getUserCacheSuffix, runWithContext } from '../src/utils/request-context'

afterEach(() => {
  datasetQueryCache.clear()
  resetMetadataCacheForTest()
})

describe('getUserCacheSuffix', () => {
  it('包含用户与排序去重后的角色并集', async () => {
    await runWithContext(
      { tenantId: 1, userId: 7, roleId: 3, roleIds: [3, 2, 2], dsType: 'all' },
      () => {
        expect(getUserCacheSuffix()).toBe('u7:r2-3')
        return Promise.resolve()
      },
    )
  })

  it('无 roleIds 时回退到单 roleId', async () => {
    await runWithContext({ tenantId: 1, userId: 7, roleId: 5, dsType: 'self' }, () => {
      expect(getUserCacheSuffix()).toBe('u7:r5')
      return Promise.resolve()
    })
  })

  it('无请求上下文时返回 u0', () => {
    expect(getUserCacheSuffix()).toBe('u0')
  })
})

describe('LruTtlCache.deleteByPredicate', () => {
  it('只删除命中谓词的 key', () => {
    const cache = new LruTtlCache<string, number>({ maxSize: 10 })
    cache.set('a:1', 1)
    cache.set('a:2', 2)
    cache.set('b:1', 3)

    expect(cache.deleteByPredicate((k) => k.startsWith('a:'))).toBe(2)
    expect(cache.get('a:1')).toBeUndefined()
    expect(cache.get('b:1')).toBe(3)
  })
})

describe('invalidateUserDatasetCache', () => {
  const empty = { columns: [], rows: [], rowCount: 0 }

  it('清理目标用户的普通/抽取/参数/角色维度缓存, 不误删其他用户与租户', () => {
    setDatasetCache('ds:1:10:100:u7', empty, 60_000)
    setDatasetCache('ds:1:10:100:u7:r2-3', empty, 60_000)
    setDatasetCache('ds:1:10:100:u7:r2-3:extract', empty, 60_000)
    setDatasetCache('ds:1:10:100:u7:r2-3:{"p":1}', empty, 60_000)
    setDatasetCache('ds:1:10:100:u70', empty, 60_000)
    setDatasetCache('ds:1:10:100:u17', empty, 60_000)
    setDatasetCache('ds:2:11:100:u7', empty, 60_000)

    expect(invalidateUserDatasetCache(1, 7)).toBe(4)
    expect(datasetQueryCache.get('ds:1:10:100:u70')).toBeDefined()
    expect(datasetQueryCache.get('ds:1:10:100:u17')).toBeDefined()
    expect(datasetQueryCache.get('ds:2:11:100:u7')).toBeDefined()
  })

  it('无匹配 key 时返回 0', () => {
    expect(invalidateUserDatasetCache(1, 999)).toBe(0)
  })
})

describe('invalidateUserMetadata', () => {
  it('只清理目标用户的 rls/cols/distinct 元数据', async () => {
    await cachedMetadata('meta:ds:1:10:rls:7:2-3', () => Promise.resolve(['row-rule']))
    await cachedMetadata('meta:ds:1:10:cols:7:2-3', () => Promise.resolve(['hidden-field']))
    await cachedMetadata('meta:ds:1:10:distinct:7:2-3:hash', () =>
      Promise.resolve({ values: [] }),
    )
    await cachedMetadata('meta:ds:1:10:rls:8:2-3', () => Promise.resolve(['other-user']))
    await cachedMetadata('meta:ds:1:10:row', () => Promise.resolve({ fields: [] }))
    await cachedMetadata('meta:ds:2:11:rls:7:2-3', () => Promise.resolve(['other-tenant']))

    expect(invalidateUserMetadata(1, 7)).toBe(3)
    // 其他用户、数据集级元数据与其它租户均保留
    expect(metadataCacheSize()).toBe(3)
  })
})
