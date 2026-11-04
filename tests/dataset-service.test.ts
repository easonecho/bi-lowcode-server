/**
 * 数据集 Service 组合根冒烟测试
 * 拆分后公共 API 必须保持兼容，供 routes / alert / report / share 等模块直接引用。
 */
import { describe, expect, it } from 'vitest'
import { datasetService } from '../src/modules/dataset/dataset.service'

const PUBLIC_METHODS = [
  'list',
  'getById',
  'create',
  'update',
  'remove',
  'previewSql',
  'execute',
  'query',
  'fetchPage',
  'batchQuery',
  'distinctValues',
  'uploadFile',
  'replaceFileData',
  'getExtractInfo',
  'extractDataset',
  'removeExtract',
  'updateExtractRefresh',
  'validateCalcExpression',
] as const

describe('datasetService 组合根', () => {
  it('保留全部公共方法', () => {
    for (const method of PUBLIC_METHODS) {
      expect(datasetService[method], method).toBeTypeOf('function')
    }
  })

  it('无多余方法泄漏', () => {
    expect(Object.keys(datasetService).sort()).toEqual([...PUBLIC_METHODS].sort())
  })
})
