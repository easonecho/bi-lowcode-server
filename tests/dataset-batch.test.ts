/**
 * 批量取数 Service 单元测试
 * 覆盖: 分发、单项失败隔离、并发上限、数量上限。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/modules/dataset/dataset-query.service', () => ({
  execute: vi.fn(),
  query: vi.fn(),
}))

vi.mock('../src/modules/dataset/dataset-page.service', () => ({
  fetchPage: vi.fn(),
}))

import {
  BATCH_CONCURRENCY,
  BATCH_MAX_ITEMS,
  batchQuery,
} from '../src/modules/dataset/dataset-batch.service'
import { execute, query } from '../src/modules/dataset/dataset-query.service'
import { fetchPage } from '../src/modules/dataset/dataset-page.service'
import { BizException } from '../src/utils/biz-error'
import { ErrorCode } from '../src/constants/error-code'
import { DEFAULT_QUERY_LIMIT } from '../src/modules/dataset/dataset-helpers'

const executeMock = vi.mocked(execute)
const queryMock = vi.mocked(query)
const fetchPageMock = vi.mocked(fetchPage)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('batchQuery', () => {
  it('按 kind 分发到 execute / query / page', async () => {
    executeMock.mockResolvedValueOnce({ columns: ['a'], rows: [] } as any)
    queryMock.mockResolvedValueOnce({ columns: ['b'], rows: [] } as any)
    fetchPageMock.mockResolvedValueOnce({ columns: ['c'], rows: [] } as any)

    const results = await batchQuery([
      { key: 'e', kind: 'execute', datasetId: 1, limit: 100 },
      {
        key: 'q',
        kind: 'query',
        datasetId: 2,
        query: { metrics: [{ field: 'x', aggregate: 'sum' }] } as any,
      },
      { key: 'p', kind: 'page', datasetId: 3, page: { offset: 10, limit: 50 } },
    ])

    expect(executeMock).toHaveBeenCalledWith(1, 100, undefined)
    expect(queryMock).toHaveBeenCalledWith(2, expect.anything(), undefined)
    expect(fetchPageMock).toHaveBeenCalledWith(3, { offset: 10, limit: 50 })
    expect(results.map((r) => r.ok)).toEqual([true, true, true])
    expect(results.map((r) => r.key)).toEqual(['e', 'q', 'p'])
  })

  it('execute 未指定 limit 时使用默认上限', async () => {
    executeMock.mockResolvedValueOnce({ columns: [], rows: [] } as any)
    await batchQuery([{ kind: 'execute', datasetId: 1 }])
    expect(executeMock).toHaveBeenCalledWith(1, DEFAULT_QUERY_LIMIT, undefined)
  })

  it('单个数据集失败不影响其它项, 业务错误保留原始提示', async () => {
    executeMock
      .mockResolvedValueOnce({ columns: [], rows: [] } as any)
      .mockRejectedValueOnce(new BizException(ErrorCode.DATASET_NOT_FOUND, '数据集不存在'))
      .mockResolvedValueOnce({ columns: [], rows: [] } as any)

    const results = await batchQuery([
      { kind: 'execute', datasetId: 1 },
      { kind: 'execute', datasetId: 2 },
      { kind: 'execute', datasetId: 3 },
    ])

    expect(results[0].ok).toBe(true)
    expect(results[1].ok).toBe(false)
    expect(results[1].error).toEqual({ code: ErrorCode.DATASET_NOT_FOUND, message: '数据集不存在' })
    expect(results[2].ok).toBe(true)
  })

  it('非业务异常只回传统一文案, 不泄漏内部错误', async () => {
    executeMock.mockRejectedValueOnce(new Error('SELECT * FROM secret_table failed'))
    const results = await batchQuery([{ kind: 'execute', datasetId: 1 }])

    expect(results[0].ok).toBe(false)
    expect(results[0].error?.code).toBe(ErrorCode.DATASET_QUERY_FAILED)
    expect(results[0].error?.message).toBe('数据集查询失败')
    expect(results[0].error?.message).not.toContain('secret_table')
  })

  it('并发不超过 BATCH_CONCURRENCY', async () => {
    let active = 0
    let maxActive = 0
    executeMock.mockImplementation(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      return { columns: [], rows: [] } as any
    })

    await batchQuery(
      Array.from({ length: 8 }, (_, i) => ({ kind: 'execute' as const, datasetId: i + 1 })),
    )

    expect(maxActive).toBeLessThanOrEqual(BATCH_CONCURRENCY)
    expect(maxActive).toBeGreaterThan(1)
  })

  it('超过上限时拒绝, 空数组返回空结果', async () => {
    await expect(
      batchQuery(
        Array.from({ length: BATCH_MAX_ITEMS + 1 }, (_, i) => ({
          kind: 'execute' as const,
          datasetId: i + 1,
        })),
      ),
    ).rejects.toBeInstanceOf(BizException)

    await expect(batchQuery([])).resolves.toEqual([])
  })
})
