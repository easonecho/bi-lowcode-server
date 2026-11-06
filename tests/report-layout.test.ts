import { describe, it, expect } from 'vitest'
import { parseLayoutComponents } from '../src/modules/report/report.service'

/**
 * 报表快照数据源: 编辑器保存的是 Dashboard.layout,
 * 这里守住「可见 + 已绑定数据集」的组件解析规则。
 */
describe('parseLayoutComponents', () => {
  it('解析出可见且绑定了数据集的组件', () => {
    const layout = {
      version: '1.0',
      canvas: {},
      components: [
        { type: 'bar', name: '销售趋势', visible: true, dataSource: { datasetId: 3 } },
        { type: 'pie', name: '占比', dataSource: { datasetId: 4 } },
      ],
    }
    expect(parseLayoutComponents(layout)).toEqual([
      { type: 'bar', name: '销售趋势', datasetId: 3 },
      { type: 'pie', name: '占比', datasetId: 4 },
    ])
  })

  it('跳过隐藏组件与未绑定数据集的组件', () => {
    const layout = {
      components: [
        { type: 'bar', name: '隐藏图', visible: false, dataSource: { datasetId: 1 } },
        { type: 'text', name: '文本' },
        { type: 'bar', name: '无数据集', dataSource: { datasetId: null } },
        { type: 'bar', name: '非法 ID', dataSource: { datasetId: -1 } },
      ],
    }
    expect(parseLayoutComponents(layout)).toEqual([])
  })

  it('容错非法布局结构', () => {
    expect(parseLayoutComponents(null)).toEqual([])
    expect(parseLayoutComponents(undefined)).toEqual([])
    expect(parseLayoutComponents({})).toEqual([])
    expect(parseLayoutComponents({ components: 'not-an-array' })).toEqual([])
    expect(parseLayoutComponents({ components: [null, 'x', 1] })).toEqual([])
  })
})
