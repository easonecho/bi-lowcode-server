/**
 * ============================================================================
 * 表格文件解析 (Excel .xlsx / CSV) — 供文件数据集上传使用
 * ============================================================================
 * 输出统一结构: { columns: [{ name, type }], rows: [{ 列名: 值 }] }
 *   - 类型推断: number / boolean / date / string (采样前 200 个非空值)
 *   - 推断结果会把非空值转为对应 JS 类型后再落库
 *   - .xls (旧版二进制) 不支持, 由上层提示用户另存为 .xlsx
 * ============================================================================
 */
import ExcelJS from 'exceljs'

export interface ParsedColumn {
  name: string
  type: 'string' | 'number' | 'boolean' | 'date'
}

export interface ParsedTable {
  columns: ParsedColumn[]
  rows: Record<string, unknown>[]
}

/** 类型推断采样行数 */
const TYPE_SAMPLE_SIZE = 200
/** ISO/常见日期字符串 (2026-10-26, 2026/10/26, 2026-10-26 08:30:00) */
const DATE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?Z?)?$/
const BOOL_RE = /^(true|false)$/i

// ============================================================================
// Excel (.xlsx)
// ============================================================================

/** ExcelJS 单元格值规范化 → JS 原始值 (null / number / boolean / Date / string) */
function normalizeCell(value: ExcelJS.CellValue): string | number | boolean | Date | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') {
    if (value instanceof Date) return value
    // 富文本
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((r) => r.text).join('')
    }
    // 公式单元格 → 取计算结果
    if ('formula' in value) {
      const result = (value as { result?: unknown }).result
      if (result === null || result === undefined) return null
      if (typeof result === 'object') {
        return result instanceof Date ? result : null
      }
      return normalizeCell(result as ExcelJS.CellValue)
    }
    // 超链接 / 混合文本
    if ('text' in value) {
      const text = (value as { text?: unknown }).text
      return text === null || text === undefined ? null : String(text)
    }
    // 错误值 (#DIV/0! 等)
    if ('error' in value) return null
    return null
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const s = String(value)
  return s === '' ? null : s
}

/** 解析 .xlsx (取第一个工作表, 首行作表头) */
export async function parseXlsx(buffer: Buffer): Promise<ParsedTable> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer)
  const sheet = wb.worksheets[0]
  if (!sheet) throw new Error('Excel 文件中没有工作表')

  // 找表头: 第一行中非空单元格数量 >= 1 的行 (跳过空行)
  let headerRowIdx = 0
  for (let i = 1; i <= Math.min(sheet.rowCount, 20); i++) {
    const row = sheet.getRow(i)
    const hasValue =
      row.values && (row.values as unknown[]).slice(1).some((v) => v !== null && v !== undefined)
    if (hasValue) {
      headerRowIdx = i
      break
    }
  }
  if (!headerRowIdx) throw new Error('文件内容为空, 缺少表头行')

  const headerRow = sheet.getRow(headerRowIdx)
  const maxCol = headerRow.cellCount
  // 列名: 空表头自动补 "列N", 重名追加序号
  const colNames: string[] = []
  const used = new Map<string, number>()
  for (let c = 1; c <= maxCol; c++) {
    const v = normalizeCell(headerRow.getCell(c).value)
    let name = v === null ? '' : String(v).trim()
    if (!name) name = `列${c}`
    const count = used.get(name) ?? 0
    used.set(name, count + 1)
    if (count > 0) name = `${name}_${count + 1}`
    colNames.push(name)
  }

  // 数据行: 表头之后, 跳过整行为空的行
  const matrix: (string | number | boolean | Date | null)[][] = []
  for (let r = headerRowIdx + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r)
    const cells: (string | number | boolean | Date | null)[] = []
    let hasValue = false
    for (let c = 1; c <= maxCol; c++) {
      const v = normalizeCell(row.getCell(c).value)
      cells.push(v)
      if (v !== null) hasValue = true
    }
    if (hasValue) matrix.push(cells)
  }

  return buildTable(colNames, matrix)
}

// ============================================================================
// CSV (RFC 4180: 引号包裹/双引号转义/跨行, 自动嗅探分隔符)
// ============================================================================

/** 解析一行外的完整 CSV 文本 → 二维数组 */
function splitCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
      i++
      continue
    }
    if (ch === delimiter) {
      row.push(field)
      field = ''
      i++
      continue
    }
    if (ch === '\r') {
      i++
      continue
    }
    if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      i++
      continue
    }
    field += ch
    i++
  }
  // 最后一行 (无换行结尾)
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** 分隔符嗅探: 取前几行中 (引号外) 出现次数最多的候选符 */
function sniffDelimiter(text: string): string {
  const candidates = [',', ';', '\t']
  const sample = text.slice(0, 5000)
  let best = ','
  let bestCount = 0
  for (const d of candidates) {
    let count = 0
    let inQuotes = false
    for (const ch of sample) {
      if (ch === '"') inQuotes = !inQuotes
      else if (ch === d && !inQuotes) count++
    }
    if (count > bestCount) {
      best = d
      bestCount = count
    }
  }
  return best
}

/** 解析 CSV 文本 */
export function parseCsvText(raw: string): ParsedTable {
  // 去 BOM
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (!text.trim()) throw new Error('CSV 文件内容为空')
  const delimiter = sniffDelimiter(text)
  const matrix = splitCsv(text, delimiter)
  if (matrix.length === 0) throw new Error('CSV 文件内容为空')

  const header = matrix[0]
  const colNames: string[] = []
  const used = new Map<string, number>()
  for (let c = 0; c < header.length; c++) {
    let name = (header[c] ?? '').trim()
    if (!name) name = `列${c + 1}`
    const count = used.get(name) ?? 0
    used.set(name, count + 1)
    if (count > 0) name = `${name}_${count + 1}`
    colNames.push(name)
  }

  const body: (string | number | boolean | Date | null)[][] = []
  for (let r = 1; r < matrix.length; r++) {
    const src = matrix[r]
    if (src.every((v) => (v ?? '').trim() === '')) continue // 跳过空行
    const cells: (string | number | boolean | Date | null)[] = []
    for (let c = 0; c < colNames.length; c++) {
      const v = (src[c] ?? '').trim()
      cells.push(v === '' ? null : v)
    }
    body.push(cells)
  }

  return buildTable(colNames, body)
}

// ============================================================================
// 类型推断 + 表构建
// ============================================================================

function inferType(values: (string | number | boolean | Date | null)[]): ParsedColumn['type'] {
  const sample: (string | number | boolean | Date)[] = []
  for (const v of values) {
    if (v === null) continue
    sample.push(v)
    if (sample.length >= TYPE_SAMPLE_SIZE) break
  }
  if (sample.length === 0) return 'string'
  if (sample.every((v) => typeof v === 'number')) return 'number'
  if (sample.every((v) => typeof v === 'boolean')) return 'boolean'
  if (sample.every((v) => v instanceof Date)) return 'date'
  if (
    sample.every(
      (v) =>
        v instanceof Date ||
        (typeof v === 'string' &&
          DATE_RE.test(v.trim()) &&
          !Number.isNaN(new Date(v.trim().replace(' ', 'T')).getTime())),
    )
  ) {
    return 'date'
  }
  if (sample.every((v) => typeof v === 'string' && BOOL_RE.test(v.trim()))) return 'boolean'
  if (
    sample.every(
      (v) =>
        typeof v === 'number' ||
        (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))),
    )
  ) {
    return 'number'
  }
  return 'string'
}

/** 二维数组 → 类型化 ParsedTable (按推断类型转换非空值) */
function buildTable(
  colNames: string[],
  matrix: (string | number | boolean | Date | null)[][],
): ParsedTable {
  const columns: ParsedColumn[] = colNames.map((name, c) => ({
    name,
    type: inferType(matrix.map((row) => row[c])),
  }))

  const rows: Record<string, unknown>[] = matrix.map((row) => {
    const obj: Record<string, unknown> = {}
    for (let c = 0; c < colNames.length; c++) {
      const v = row[c]
      const type = columns[c].type
      if (v === null) {
        obj[colNames[c]] = null
        continue
      }
      switch (type) {
        case 'number':
          obj[colNames[c]] = typeof v === 'number' ? v : Number(v)
          break
        case 'boolean':
          obj[colNames[c]] = typeof v === 'boolean' ? v : String(v).trim().toLowerCase() === 'true'
          break
        case 'date': {
          if (v instanceof Date) obj[colNames[c]] = v.toISOString()
          else {
            const d = new Date(String(v).trim().replace(' ', 'T'))
            obj[colNames[c]] = Number.isNaN(d.getTime()) ? String(v) : d.toISOString()
          }
          break
        }
        default:
          obj[colNames[c]] = String(v)
      }
    }
    return obj
  })

  return { columns, rows }
}

/** 按扩展名分发解析 (ext 小写, 含点) */
export async function parseTabularFile(buffer: Buffer, ext: string): Promise<ParsedTable> {
  switch (ext) {
    case '.xlsx':
      return parseXlsx(buffer)
    case '.csv':
      return parseCsvText(buffer.toString('utf8'))
    case '.xls':
      throw new Error('暂不支持旧版 .xls 格式, 请在 Excel 中另存为 .xlsx 后重新上传')
    default:
      throw new Error(`不支持的文件格式 "${ext}", 仅支持 .xlsx / .csv`)
  }
}
