import { describe, expect, it } from 'vitest'
import { buildCanvasPdf, readPngSize } from '../src/utils/report-pdf'

/** 1x1 透明 PNG，用于验证 PDF 嵌入流程 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('readPngSize', () => {
  it('读取 PNG 宽高', () => {
    expect(readPngSize(PNG_1X1)).toEqual({ width: 1, height: 1 })
  })

  it('非 PNG 数据返回 null', () => {
    expect(readPngSize(Buffer.from('not a png'))).toBeNull()
    expect(readPngSize(Buffer.alloc(32))).toBeNull()
  })
})

describe('buildCanvasPdf', () => {
  it('将画布 PNG 封装为 PDF', async () => {
    const pdf = await buildCanvasPdf({ title: 'Sales Dashboard', image: PNG_1X1 })

    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.length).toBeGreaterThan(500)
  })

  it('中文标题无可用字体时跳过标题但仍生成 PDF', async () => {
    const pdf = await buildCanvasPdf({ title: '销售看板', image: PNG_1X1 }, [])

    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
  })
})
