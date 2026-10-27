import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { parseCsvText, parseXlsx, parseTabularFile } from '../src/utils/tabular-file'

async function buildXlsx(rows: (string | number | boolean | Date | null)[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  for (const r of rows) ws.addRow(r)
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf as ArrayBuffer)
}

describe('tabular-file - CSV', () => {
  it('基础解析 + 类型推断', () => {
    const csv = '姓名,年龄,在职,入职日期\n张三,28,true,2026-01-15\n李四,35,false,2025-12-01\n'
    const t = parseCsvText(csv)
    expect(t.columns.map((c) => c.name)).toEqual(['姓名', '年龄', '在职', '入职日期'])
    expect(t.columns.map((c) => c.type)).toEqual(['string', 'number', 'boolean', 'date'])
    expect(t.rows[0]['姓名']).toBe('张三')
    expect(t.rows[0]['年龄']).toBe(28)
    expect(t.rows[1]['在职']).toBe(false)
    expect(String(t.rows[1]['入职日期'])).toContain('2025-12-01')
  })

  it('引号包裹与双引号转义', () => {
    const csv = 'a,b\n"he said ""hi""",2\n"multi\nline",3\n'
    const t = parseCsvText(csv)
    expect(t.rows[0]['a']).toBe('he said "hi"')
    expect(t.rows[1]['a']).toBe('multi\nline')
    expect(t.rows[1]['b']).toBe(3)
  })

  it('分号分隔符嗅探', () => {
    const t = parseCsvText('a;b\n1;2\n3;4\n')
    expect(t.columns.map((c) => c.name)).toEqual(['a', 'b'])
    expect(t.rows[1]['b']).toBe(4)
  })

  it('BOM 剥离 + 空表头补全 + 重名去重', () => {
    const t = parseCsvText('\uFEFF,name,\n1,x,9\n')
    expect(t.columns[0].name).toBe('列1')
    expect(t.columns[1].name).toBe('name')
    expect(t.columns[2].name).toBe('列3')
  })

  it('空值保留 null, 空行跳过', () => {
    const t = parseCsvText('a,b,c\n1,,x\n\n,,\n2,3,z\n')
    expect(t.rows.length).toBe(2)
    expect(t.rows[0]['b']).toBeNull()
    expect(t.rows[1]['a']).toBe(2)
  })

  it('空文件抛错', () => {
    expect(() => parseCsvText('')).toThrow()
    expect(() => parseCsvText('   \n')).toThrow()
  })
})

describe('tabular-file - XLSX', () => {
  it('roundtrip: 表头/数字/日期/布尔/富文本跳过空行', async () => {
    const buf = await buildXlsx([
      ['产品', '销量', '单价', '上架日期', null],
      ['苹果', 120, 3.5, new Date('2026-01-05T00:00:00Z'), 'x'],
      [],
      ['香蕉', 80, 2.8, new Date('2026-02-10T00:00:00Z'), 'y'],
    ])
    const t = await parseXlsx(buf)
    // 注意: ExcelJS 会裁剪行尾的空单元格, 纯 null 尾列实际不存在
    expect(t.columns.map((c) => c.name)).toEqual(['产品', '销量', '单价', '上架日期'])
    expect(t.columns.map((c) => c.type)).toEqual(['string', 'number', 'number', 'date'])
    expect(t.rows.length).toBe(2)
    expect(t.rows[0]['产品']).toBe('苹果')
    expect(t.rows[0]['销量']).toBe(120)
    expect(String(t.rows[0]['上架日期'])).toContain('2026-01-05')
  })

  it('公式单元格取计算结果', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('S')
    ws.addRow(['a', 'b'])
    ws.addRow([1, 2])
    ws.getCell('C1').value = 'c'
    const c2 = ws.getCell('C2')
    c2.value = { formula: 'A2+B2', result: 3 } as ExcelJS.CellValue
    const buf = Buffer.from(await wb.xlsx.writeBuffer())
    const t = await parseXlsx(buf)
    expect(t.columns.map((c) => c.name)).toEqual(['a', 'b', 'c'])
    expect(t.rows[0]['c']).toBe(3)
  })

  it('重名表头自动去重', async () => {
    const buf = await buildXlsx([
      ['name', 'name', 'name'],
      [1, 2, 3],
    ])
    const t = await parseXlsx(buf)
    expect(t.columns.map((c) => c.name)).toEqual(['name', 'name_2', 'name_3'])
  })

  it('全空文件抛错', async () => {
    const buf = await buildXlsx([[null, null], [null, null]])
    await expect(parseXlsx(buf)).rejects.toThrow()
  })
})

describe('parseTabularFile - 分发与格式拦截', () => {
  it('.csv 走 CSV 解析', async () => {
    const t = await parseTabularFile(Buffer.from('a,b\n1,2\n'), '.csv')
    expect(t.rows[0]['a']).toBe(1)
  })

  it('.xls 明确提示另存为 .xlsx', async () => {
    await expect(parseTabularFile(Buffer.from('xx'), '.xls')).rejects.toThrow(/\.xlsx/)
  })

  it('未知扩展名抛错', async () => {
    await expect(parseTabularFile(Buffer.from('xx'), '.docx')).rejects.toThrow(/不支持/)
  })
})
