import { existsSync } from 'fs'
import PDFDocument from 'pdfkit'
import logger from './logger'

/** PDF 中文字体候选: 优先环境变量, 其次常见系统/容器字体路径 */
export interface ReportFontCandidate {
  path: string
  family?: string
}

export const DEFAULT_REPORT_FONT_CANDIDATES: ReportFontCandidate[] = [
  { path: process.env.REPORT_PDF_FONT_PATH || '', family: process.env.REPORT_PDF_FONT_FAMILY },
  { path: '/usr/share/fonts/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC' },
  {
    path: '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    family: 'Noto Sans CJK SC',
  },
  { path: '/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc', family: 'WenQuanYi Zen Hei' },
  { path: '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', family: 'WenQuanYi Zen Hei' },
  { path: 'C:\\Windows\\Fonts\\msyh.ttc', family: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\simhei.ttf' },
].filter((item) => item.path) as ReportFontCandidate[]

const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/

export function containsCjk(text: string): boolean {
  return CJK_PATTERN.test(text)
}

/** 解析可用的中文字体 (仅检查文件存在, 实际可用性由 PDFKit 注册时校验) */
export function resolveReportFont(
  candidates: ReportFontCandidate[] = DEFAULT_REPORT_FONT_CANDIDATES,
  exists: (path: string) => boolean = existsSync,
): ReportFontCandidate | null {
  return candidates.find((item) => exists(item.path)) ?? null
}

/** PDF 附件文件名: 去掉非法字符, 附加日期 */
export function buildReportPdfFilename(dashboardName: string, now: Date): string {
  const cleaned = dashboardName
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 60)
  // 纯空白名称清理后只剩占位下划线, 回退为 report
  const safe = cleaned.replace(/_/g, '').length > 0 ? cleaned : 'report'
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate(),
  ).padStart(2, '0')}`
  return `${safe}-${stamp}.pdf`
}

export interface ReportPdfChart {
  name: string
  datasetName: string | null
  columns: string[]
  rows: Record<string, unknown>[]
  truncated: boolean
  error?: string
}

export interface ReportPdfInput {
  title: string
  dashboardName: string
  generatedAt: string
  chartCount: number
  charts: ReportPdfChart[]
}

const PAGE_MARGIN = 40
const MAX_COLUMNS = 6
const ROW_HEIGHT = 16
const HEADER_HEIGHT = 18

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function truncateCell(text: string, max = 40): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 生成报表 PDF。
 * 内容含中文但没有任何可用中文字体时返回 null, 由调用方降级为无附件邮件, 避免乱码。
 */
export async function buildReportPdf(
  input: ReportPdfInput,
  candidates: ReportFontCandidate[] = DEFAULT_REPORT_FONT_CANDIDATES,
): Promise<Buffer | null> {
  const needsCjk = containsCjk(
    [input.title, input.dashboardName, ...input.charts.map((c) => c.name)].join(' '),
  )
  const fontCandidate = resolveReportFont(candidates)
  if (needsCjk && !fontCandidate) {
    logger.warn({ module: 'report', action: 'pdf' }, '未找到中文字体, 已跳过 PDF 附件')
    return null
  }

  const doc = new PDFDocument({
    size: 'A4',
    margin: PAGE_MARGIN,
    info: { Title: input.title, Creator: 'BI Report' },
  })
  const chunks: Buffer[] = []
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  // 优先注册中文字体; pdfkit 的 registerFont 为惰性注册, 需在 font() 时才能真正校验,
  // 因此逐个候选尝试, 全部失败时回退 Helvetica
  let fontName = 'Helvetica'
  const availableFonts = candidates.filter((item) => existsSync(item.path))
  for (const candidate of availableFonts) {
    try {
      doc.registerFont('report-font', candidate.path, candidate.family)
      doc.font('report-font')
      fontName = 'report-font'
      break
    } catch (e) {
      logger.warn(
        {
          module: 'report',
          action: 'pdf',
          fontPath: candidate.path,
          family: candidate.family,
          reason: e instanceof Error ? e.message : String(e),
        },
        '中文字体注册失败',
      )
    }
  }
  if (fontName === 'Helvetica' && needsCjk) {
    logger.warn({ module: 'report', action: 'pdf' }, '中文字体不可用, 已跳过 PDF 附件')
    doc.end()
    await done
    return null
  }

  const contentWidth = doc.page.width - PAGE_MARGIN * 2
  doc.font(fontName).fontSize(16).fillColor('#111111').text(input.title)
  doc.moveDown(0.35)
  doc
    .fontSize(9)
    .fillColor('#666666')
    .text(
      `看板: ${input.dashboardName}    图表数: ${input.chartCount}    生成时间: ${new Date(
        input.generatedAt,
      ).toLocaleString('zh-CN')}`,
    )
  doc.moveDown(0.8)

  const ensureSpace = (height: number) => {
    if (doc.y + height > doc.page.height - PAGE_MARGIN - 10) doc.addPage()
  }

  input.charts.forEach((chart, index) => {
    ensureSpace(70)
    doc
      .fillColor('#111111')
      .fontSize(12)
      .text(`${index + 1}. ${chart.name}`)
    doc.moveDown(0.2)
    const meta = `数据集: ${chart.datasetName || '-'}    行数: ${chart.rows.length}${
      chart.truncated ? '（已截断）' : ''
    }`
    doc.fontSize(8).fillColor('#888888').text(meta)
    doc.moveDown(0.25)

    if (chart.error) {
      doc.fontSize(9).fillColor('#c0392b').text(`数据加载失败: ${chart.error}`)
      doc.moveDown(0.8)
      return
    }
    if (chart.rows.length === 0) {
      doc.fontSize(9).fillColor('#999999').text('无数据')
      doc.moveDown(0.8)
      return
    }

    const columns = (chart.columns.length > 0 ? chart.columns : Object.keys(chart.rows[0]))
      .slice(0, MAX_COLUMNS)
      .map(String)
    const colWidth = contentWidth / columns.length

    // 表头
    ensureSpace(HEADER_HEIGHT + ROW_HEIGHT)
    const headerY = doc.y
    doc.save().rect(PAGE_MARGIN, headerY, contentWidth, HEADER_HEIGHT).fill('#f2f3f5').restore()
    doc.fillColor('#333333').fontSize(8)
    columns.forEach((column, colIndex) => {
      doc.text(truncateCell(column, 20), PAGE_MARGIN + colIndex * colWidth + 4, headerY + 5, {
        width: colWidth - 8,
        lineBreak: false,
        ellipsis: true,
      })
    })
    doc.y = headerY + HEADER_HEIGHT

    // 数据行
    chart.rows.forEach((row) => {
      ensureSpace(ROW_HEIGHT)
      const y = doc.y
      doc.fillColor('#444444').fontSize(8)
      columns.forEach((column, colIndex) => {
        doc.text(
          truncateCell(cellText(row[column])),
          PAGE_MARGIN + colIndex * colWidth + 4,
          y + 4,
          {
            width: colWidth - 8,
            lineBreak: false,
            ellipsis: true,
          },
        )
      })
      doc
        .save()
        .moveTo(PAGE_MARGIN, y + ROW_HEIGHT)
        .lineTo(PAGE_MARGIN + contentWidth, y + ROW_HEIGHT)
        .strokeColor('#eeeeee')
        .lineWidth(0.5)
        .stroke()
        .restore()
      doc.y = y + ROW_HEIGHT
    })
    doc.moveDown(0.8)
  })

  doc.end()
  return done
}

export interface CanvasPdfInput {
  title: string
  image: Buffer
}

/** 读取 PNG 宽高 (IHDR), 非 PNG 或尺寸非法返回 null */
export function readPngSize(buffer: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  // PNG 文件签名: 89 50 4E 47 0D 0A 1A 0A
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

/**
 * 生成画布 PDF: 将前端导出的 PNG 整图嵌入 A4 页面。
 *
 * 不依赖 Chromium: 图像由浏览器渲染, 服务端只负责排版与封装。
 * 标题含中文且无可用中文字体时跳过标题, 保证图表图像本身不受影响。
 */
export function buildCanvasPdf(
  input: CanvasPdfInput,
  candidates: ReportFontCandidate[] = DEFAULT_REPORT_FONT_CANDIDATES,
): Promise<Buffer> {
  const size = readPngSize(input.image)
  const landscape = !!size && size.width > size.height
  const margin = 24
  const doc = new PDFDocument({
    size: 'A4',
    layout: landscape ? 'landscape' : 'portrait',
    margin,
    info: { Title: input.title, Creator: 'BI Report' },
  })
  const chunks: Buffer[] = []
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  let top = margin
  const fontCandidate = resolveReportFont(candidates)
  const canDrawTitle = !!input.title && (!containsCjk(input.title) || !!fontCandidate)
  if (canDrawTitle) {
    try {
      if (fontCandidate) {
        doc.registerFont('canvas-font', fontCandidate.path, fontCandidate.family)
        doc.font('canvas-font')
      }
      doc
        .fontSize(14)
        .fillColor('#111111')
        .text(input.title, margin, top, {
          width: doc.page.width - margin * 2,
          ellipsis: true,
        })
      top = doc.y + 8
    } catch (e) {
      logger.warn(
        {
          module: 'report',
          action: 'canvas-pdf',
          reason: e instanceof Error ? e.message : String(e),
        },
        '画布 PDF 标题绘制失败, 已跳过标题',
      )
      top = margin
    }
  }

  doc.image(input.image, margin, top, {
    fit: [doc.page.width - margin * 2, doc.page.height - top - margin],
    align: 'center',
    valign: 'center',
  })
  doc.end()
  return done
}
