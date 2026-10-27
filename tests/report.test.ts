import { describe, expect, it } from 'vitest'
import { formatReportTitle, truncateRows } from '../src/utils/report-format'

describe('formatReportTitle', () => {
  it('包含看板名与本地时间戳', () => {
    const date = new Date(2026, 9, 27, 9, 5)
    expect(formatReportTitle('销售看板', date)).toBe('【定时报表】销售看板 2026-10-27 09:05')
  })
})

describe('truncateRows', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]

  it('未超限时原样返回且不标记截断', () => {
    const result = truncateRows(rows, 5)
    expect(result.rows).toHaveLength(3)
    expect(result.truncated).toBe(false)
  })

  it('超限时截断并标记', () => {
    const result = truncateRows(rows, 2)
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0]).toEqual({ id: 1 })
    expect(result.truncated).toBe(true)
  })

  it('非法输入降级为空数组', () => {
    const result = truncateRows(null as unknown as unknown[], 3)
    expect(result.rows).toEqual([])
    expect(result.truncated).toBe(false)
  })
})
