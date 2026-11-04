/**
 * 导出流式序列化单测: CSV/JSON 分块, XLSX streaming writer 产物可被正常读取。
 */
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import {
  createCsvStream,
  createJsonStream,
  createXlsxStream,
} from '../src/modules/export/export.service'

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('createCsvStream', () => {
  it('输出 BOM、表头、CSV 转义并跨分块写入', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({
      name: i === 0 ? 'a,"b"' : `row-${i}`,
      value: i,
    }))
    const buffer = await collect(createCsvStream(['name', 'value'], rows))
    const text = buffer.toString('utf8')

    expect(text.startsWith('\uFEFFname,value\n')).toBe(true)
    expect(text).toContain('"a,""b"""')
    // 1001 行 + 表头，且不是一次性拼成单行
    expect(text.trim().split('\n')).toHaveLength(1002)
  })
})

describe('createJsonStream', () => {
  it('输出合法 JSON 并携带额外元信息', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: i, name: `n${i}` }))
    const text = (
      await collect(createJsonStream(['id', 'name'], rows, { chart: { type: 'bar' } }))
    ).toString('utf8')
    const parsed = JSON.parse(text)
    expect(parsed.chart).toEqual({ type: 'bar' })
    expect(parsed.columns).toEqual(['id', 'name'])
    expect(parsed.rows).toHaveLength(1001)
    expect(parsed.rows[1000]).toEqual({ id: 1000, name: 'n1000' })
  })
})

describe('createXlsxStream', () => {
  it('生成可被 ExcelJS 读取的 xlsx 流', async () => {
    const rows = [
      { region: '华东', sales: 100 },
      { region: '华南', sales: 200 },
    ]
    const buffer = await collect(createXlsxStream(['region', 'sales'], rows, '销售明细'))
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buffer as any)
    const ws = workbook.getWorksheet('销售明细')
    expect(ws?.getCell('A1').value).toBe('region')
    expect(ws?.getCell('B1').value).toBe('sales')
    expect(ws?.getCell('A2').value).toBe('华东')
    expect(ws?.getCell('B3').value).toBe(200)
  })
})
