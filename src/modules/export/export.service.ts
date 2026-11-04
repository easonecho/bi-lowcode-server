/**
 * 数据导出模块 Service
 * 支持 CSV / JSON / Excel(xlsx) 三种格式。
 *
 * P1 优化: 全部改为流式序列化, 避免 1 万行 × N 列先拼成超大字符串/整份 xlsx Buffer;
 * Koa 直接把 Readable 管道给客户端, 内存占用只与单个分块有关。
 */
import { Readable, PassThrough } from 'node:stream'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { datasetService } from '../dataset/dataset.service'
import { MAX_QUERY_LIMIT } from '../dataset/dataset-helpers'
import { chartService } from '../chart/chart.service'
import logger from '../../utils/logger'
import ExcelJS from 'exceljs'

/** 导出行数上限: 与数据集查询硬上限保持一致 */
export const MAX_EXPORT_ROWS = MAX_QUERY_LIMIT
/** CSV/JSON 每次写入的行数 (兼顾背压与字符串拼接开销) */
const STREAM_CHUNK_ROWS = 500

/** 导出文件类型 */
export type ExportFormat = 'csv' | 'json' | 'xlsx'

/** 流式导出结果: stream 由路由层直接交给 Koa 管道输出 */
export interface ExportStreamResult {
  filename: string
  contentType: string
  stream: Readable
  /** 实际导出行数 */
  rowCount: number
  /** 是否因行数上限被截断 (前端可提示用户缩小筛选范围) */
  truncated: boolean
  /** 本次导出使用的行数上限 */
  limit: number
}

function escapeCsv(value: unknown): string {
  if (value === null || value === undefined) return ''
  let s = typeof value === 'string' ? value : String(value)
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`
  return s
}

function csvRows(columns: string[], rows: any[]): string {
  return `${rows.map((row) => columns.map((c) => escapeCsv(row[c])).join(',')).join('\n')}\n`
}

/** CSV 流: BOM + 表头 + 每 500 行一个分块 */
export function createCsvStream(columns: string[], rows: any[]): Readable {
  return Readable.from(
    (function* () {
      yield `\uFEFF${columns.map(escapeCsv).join(',')}\n`
      for (let i = 0; i < rows.length; i += STREAM_CHUNK_ROWS) {
        yield csvRows(columns, rows.slice(i, i + STREAM_CHUNK_ROWS))
      }
    })(),
  )
}

/** JSON 流: 逐行 JSON.stringify, 避免一次分配整份文档 */
export function createJsonStream(
  columns: string[],
  rows: any[],
  extra?: Record<string, unknown>,
): Readable {
  return Readable.from(
    (function* () {
      const extraInner = extra ? JSON.stringify(extra).slice(1, -1) : ''
      const extraPart = extraInner ? `${extraInner},` : ''
      // JSON.stringify(object).slice(1,-1) 得到 'a":1,"b":2' 去掉首尾花括号
      yield `{${extraPart}"columns":${JSON.stringify(columns)},"rows":[`
      for (let i = 0; i < rows.length; i += STREAM_CHUNK_ROWS) {
        const chunk = rows
          .slice(i, i + STREAM_CHUNK_ROWS)
          .map((row) => JSON.stringify(row))
          .join(',')
        yield i === 0 ? chunk : `,${chunk}`
      }
      yield ']}'
    })(),
  )
}

/** Excel 工作表名清洗: 去掉非法字符并限制 31 字符 */
function safeSheetName(name: string): string {
  const cleaned = String(name || 'Sheet1')
    .replace(/[[\]:*?/\\]/g, '_')
    .trim()
  return (cleaned || 'Sheet1').slice(0, 31)
}

/**
 * XLSX 流: 使用 ExcelJS streaming writer 逐行 commit。
 * 为保证大文件速度, 只保留表头样式, 不再逐单元格加边框/对齐。
 */
export function createXlsxStream(columns: string[], rows: any[], sheetName = 'Sheet1'): Readable {
  const out = new PassThrough({ highWaterMark: 64 * 1024 })
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: out,
    useStyles: true,
    useSharedStrings: false,
  })
  const worksheet = workbook.addWorksheet(safeSheetName(sheetName))
  worksheet.columns = columns.map((col) => ({
    header: col,
    key: col,
    width: Math.max(Math.min(String(col).length * 2, 50), 12),
  }))

  const header = worksheet.getRow(1)
  header.font = { bold: true }
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE0E7FF' },
  }
  header.commit()

  // 不 await 整个 workbook.commit(): 让数据边写边管道给 HTTP 响应
  void (async () => {
    for (const row of rows) {
      worksheet.addRow(row).commit()
    }
    worksheet.commit()
    await workbook.commit()
  })().catch((err) => {
    logger.warn({ err }, 'xlsx 流式导出失败')
    out.destroy(err)
  })

  return out
}

function buildFilename(name: string, fmt: ExportFormat, custom?: string): string {
  const safe = (custom || name || 'export').replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
  const stamp = new Date().toISOString().slice(0, 10)
  return `${safe}_${stamp}.${fmt}`
}

function buildStream(
  columns: string[],
  rows: any[],
  format: ExportFormat,
  sheetName: string,
  extra?: Record<string, unknown>,
): { stream: Readable; contentType: string } {
  if (format === 'csv') {
    return { stream: createCsvStream(columns, rows), contentType: 'text/csv; charset=utf-8' }
  }
  if (format === 'json') {
    return {
      stream: createJsonStream(columns, rows, extra),
      contentType: 'application/json; charset=utf-8',
    }
  }
  return {
    stream: createXlsxStream(columns, rows, sheetName),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
}

/** 导出数据集 (流式) */
export async function streamDatasetExport(
  datasetId: number,
  format: ExportFormat,
  opts?: { limit?: number; filename?: string },
): Promise<ExportStreamResult> {
  const dataset = await datasetService.getById(datasetId)
  const limit = Math.min(Math.max(opts?.limit || MAX_EXPORT_ROWS, 1), MAX_EXPORT_ROWS)
  const { columns, rows, truncated } = (await datasetService.execute(datasetId, limit)) as {
    columns: string[]
    rows: any[]
    truncated?: boolean
  }

  const name = (dataset as any)?.name || 'dataset'
  const { stream, contentType } = buildStream(columns, rows, format, name)

  logger.info({ datasetId, format, rows: rows.length, truncated: !!truncated }, '导出数据集')
  return {
    filename: buildFilename(name, format, opts?.filename),
    contentType,
    stream,
    rowCount: rows.length,
    truncated: !!truncated,
    limit,
  }
}

/** 导出图表 (流式) */
export async function streamChartExport(
  chartId: number,
  format: ExportFormat,
  opts?: { limit?: number; filename?: string },
): Promise<ExportStreamResult> {
  const chart = await chartService.getById(chartId)
  const limit = Math.min(Math.max(opts?.limit || MAX_EXPORT_ROWS, 1), MAX_EXPORT_ROWS)
  const result = await chartService.queryData(chartId, limit)
  const { columns, rows, truncated } = result as any

  if (!columns || !rows) {
    throw new BizException(ErrorCode.EXPORT_FAILED, '图表数据为空, 无法导出')
  }

  const name = (chart as any)?.name || 'chart'
  const { stream, contentType } = buildStream(columns, rows, format, name, {
    chart: result.chart,
  })

  logger.info({ chartId, format, rows: rows.length, truncated: !!truncated }, '导出图表')
  return {
    filename: buildFilename(name, format, opts?.filename),
    contentType,
    stream,
    rowCount: rows.length,
    truncated: !!truncated,
    limit,
  }
}

export const exportService = {
  streamDatasetExport,
  streamChartExport,
}
