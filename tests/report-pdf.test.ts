import { describe, expect, it } from 'vitest'
import {
  buildReportPdf,
  buildReportPdfFilename,
  containsCjk,
  resolveReportFont,
  type ReportPdfInput,
} from '../src/utils/report-pdf'

function buildInput(overrides: Partial<ReportPdfInput> = {}): ReportPdfInput {
  return {
    title: 'Sales Report 2026-11-05',
    dashboardName: 'Sales Dashboard',
    generatedAt: '2026-11-05T02:00:00.000Z',
    chartCount: 1,
    charts: [
      {
        name: 'Monthly Trend',
        datasetName: 'sales',
        columns: ['month', 'amount'],
        rows: [
          { month: 'Jan', amount: 100 },
          { month: 'Feb', amount: 120 },
        ],
        truncated: false,
      },
    ],
    ...overrides,
  }
}

describe('containsCjk', () => {
  it('识别中文字符与全角标点', () => {
    expect(containsCjk('销售看板')).toBe(true)
    expect(containsCjk('销售，看板')).toBe(true)
    expect(containsCjk('Sales Dashboard')).toBe(false)
  })
})

describe('resolveReportFont', () => {
  it('返回第一个存在的候选字体', () => {
    const result = resolveReportFont(
      [{ path: '/missing.ttf' }, { path: '/found.ttc', family: 'Test' }],
      (path) => path === '/found.ttc',
    )
    expect(result).toEqual({ path: '/found.ttc', family: 'Test' })
  })

  it('没有可用字体时返回 null', () => {
    expect(resolveReportFont([], () => false)).toBeNull()
  })
})

describe('buildReportPdfFilename', () => {
  it('清理非法字符并附加日期', () => {
    const now = new Date(2026, 10, 5)
    expect(buildReportPdfFilename('销售/看板 v2', now)).toBe('销售_看板_v2-20261105.pdf')
  })

  it('空名称回退为 report', () => {
    expect(buildReportPdfFilename('   ', new Date(2026, 10, 5))).toBe('report-20261105.pdf')
  })
})

describe('buildReportPdf', () => {
  it('生成有效 PDF 文件头', async () => {
    const buffer = await buildReportPdf(buildInput())
    expect(buffer).not.toBeNull()
    expect(buffer!.subarray(0, 4).toString()).toBe('%PDF')
    expect(buffer!.length).toBeGreaterThan(100)
  })

  it('内容含中文但没有中文字体时返回 null', async () => {
    const buffer = await buildReportPdf(
      buildInput({ title: '销售报表', dashboardName: '销售看板' }),
      [],
    )
    expect(buffer).toBeNull()
  })
})
