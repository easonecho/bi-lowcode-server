/**
 * ============================================================================
 * 文件数据集 Service
 * - Excel(.xlsx)/CSV 上传解析, 数据存 dataset_data 表
 * - 替换文件数据集数据
 * - 扩展名 / 大小 / 行列数校验 + 中文文件名乱码修复
 * ============================================================================
 */

import path from 'path'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { prismaTransaction } from '../../utils/base-service'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'
import { parseTabularFile } from '../../utils/tabular-file'
import { getTenantId, getAuditUsername } from '../../utils/request-context'
import { invalidateDatasetCache } from '../../utils/cache'
import { invalidateDatasetMetadata } from '../../utils/metadata-cache'
import { getById } from './dataset-crud.service'

// 文件数据集限制
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024 // 10MB
const MAX_FILE_ROWS = 50000
const MAX_FILE_COLS = 200
const ALLOWED_FILE_EXTS = ['.xlsx', '.csv']

/** koa-multer 上传文件的最小结构 */
export interface UploadFile {
  originalname: string
  size: number
  buffer: Buffer
}

/**
 * 修复 busboy latin1 解码导致的中文文件名乱码:
 * UTF-8 字节被按 latin1 解码后会出现连续的 Â/Ã + 区间字符特征
 */
export function decodeFilename(raw: string): string {
  if (/[\u00c2\u00c3][\u0080-\u00bf]/.test(raw)) {
    try {
      const fixed = Buffer.from(raw, 'latin1').toString('utf8')
      if (!fixed.includes('\uFFFD')) return fixed
    } catch {
      /* 保持原样 */
    }
  }
  return raw
}

/** 校验上传文件 (扩展名 / 大小) 并解析为结构化表格 */
export async function parseUploadFile(file: UploadFile) {
  if (!file || !file.buffer) {
    throw new BizException(ErrorCode.PARAM_ERROR, '未上传文件')
  }
  const originalname = decodeFilename(file.originalname || '')
  const ext = path.extname(originalname).toLowerCase()
  if (!ALLOWED_FILE_EXTS.includes(ext)) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `不支持的文件格式 "${ext || '(无扩展名)'}", 仅支持 ${ALLOWED_FILE_EXTS.join(' / ')}${
        ext === '.xls' ? ' (旧版 .xls 请另存为 .xlsx)' : ''
      }`,
    )
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `文件大小 ${Math.ceil(file.size / 1024 / 1024)}MB 超过限制 (最大 ${MAX_UPLOAD_SIZE / 1024 / 1024}MB)`,
    )
  }

  let parsed
  try {
    parsed = await parseTabularFile(file.buffer, ext)
  } catch (err: any) {
    throw new BizException(ErrorCode.PARAM_ERROR, `文件解析失败: ${err?.message || '未知错误'}`)
  }

  if (parsed.columns.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '未识别到数据列, 请确认首行为表头')
  }
  if (parsed.columns.length > MAX_FILE_COLS) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `列数 ${parsed.columns.length} 超过限制 (最大 ${MAX_FILE_COLS} 列)`,
    )
  }
  if (parsed.rows.length === 0) {
    throw new BizException(ErrorCode.PARAM_ERROR, '文件没有数据行')
  }
  if (parsed.rows.length > MAX_FILE_ROWS) {
    throw new BizException(
      ErrorCode.PARAM_ERROR,
      `数据行 ${parsed.rows.length} 超过限制 (最大 ${MAX_FILE_ROWS} 行), 请拆分文件`,
    )
  }
  return { parsed, originalname }
}

/** 上传 Excel/CSV 创建文件数据集 (type=file, 无数据源) */
export async function uploadFile(
  file: UploadFile,
  meta: { name?: string; description?: string },
  creatorId: number,
) {
  const { parsed, originalname } = await parseUploadFile(file)
  const tenantId = getTenantId()

  const name = (
    meta.name?.trim() ||
    path.basename(originalname, path.extname(originalname)) ||
    '文件数据集'
  ).slice(0, 100)

  const record = await prismaTransaction(async (tx) => {
    const ds = await (tx as any).dataset.create({
      data: {
        name,
        description: meta.description,
        type: 'file',
        datasourceId: null,
        sql: '',
        creatorId,
        createBy: getAuditUsername(),
        tenantId,
      },
    })
    await (tx as any).datasetData.create({
      data: {
        datasetId: ds.id,
        columns: parsed.columns,
        rows: parsed.rows,
        rowCount: parsed.rows.length,
        fileName: originalname,
        fileSize: file.size,
      },
    })
    return ds
  })

  logger.info(
    {
      id: record.id,
      fileName: originalname,
      rows: parsed.rows.length,
      cols: parsed.columns.length,
    },
    '上传文件创建数据集',
  )
  return {
    ...record,
    rowCount: parsed.rows.length,
    fileName: originalname,
    columns: parsed.columns,
  }
}

/** 替换文件数据集的数据 (重新上传 Excel/CSV) */
export async function replaceFileData(id: number, file: UploadFile) {
  const ds = await getById(id)
  if (ds.type !== 'file') {
    throw new BizException(ErrorCode.PARAM_ERROR, '仅文件类型数据集支持替换数据文件')
  }
  const { parsed, originalname } = await parseUploadFile(file)
  const tenantId = getTenantId()

  await prisma.datasetData.upsert({
    where: { datasetId: id },
    create: {
      datasetId: id,
      columns: parsed.columns as any,
      rows: parsed.rows as any,
      rowCount: parsed.rows.length,
      fileName: originalname,
      fileSize: file.size,
    },
    update: {
      columns: parsed.columns as any,
      rows: parsed.rows as any,
      rowCount: parsed.rows.length,
      fileName: originalname,
      fileSize: file.size,
    },
  })

  const n = invalidateDatasetCache(tenantId, id)
  invalidateDatasetMetadata(tenantId, id)
  logger.debug({ datasetId: id, clearedEntries: n }, '文件数据替换, 清理缓存')
  logger.info({ id, fileName: originalname, rows: parsed.rows.length }, '替换文件数据集数据')
  return { rowCount: parsed.rows.length, columns: parsed.columns, fileName: originalname }
}
