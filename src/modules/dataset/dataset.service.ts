/**
 * ============================================================================
 * 数据集模块 Service (组合根)
 *
 * 原 1085 行单文件按职责拆分:
 *   - dataset-crud.service.ts     CRUD / 租户与数据范围 / 软删除
 *   - dataset-query.service.ts    SQL 预览 / execute / 聚合下推
 *   - dataset-file.service.ts     Excel/CSV 文件数据集上传与替换
 *   - dataset-extract.service.ts  抽取模式快照管理
 *   - dataset-helpers.ts          参数化 SQL / 字段配置 / 表达式校验等纯函数
 *
 * 对外命名导出与 datasetService 对象保持兼容。
 * ============================================================================
 */

import { list, getById, create, update, remove } from './dataset-crud.service'
import { previewSql, execute, query } from './dataset-query.service'
import { fetchPage } from './dataset-page.service'
import { distinctValues } from './dataset-distinct.service'
import { batchQuery } from './dataset-batch.service'
import { uploadFile, replaceFileData } from './dataset-file.service'
import {
  getExtractInfo,
  extractDataset,
  removeExtract,
  updateExtractRefresh,
} from './dataset-extract.service'
import { validateCalcExpression } from './dataset-helpers'

export {
  list,
  getById,
  create,
  update,
  remove,
  previewSql,
  execute,
  query,
  fetchPage,
  batchQuery,
  distinctValues,
  uploadFile,
  replaceFileData,
  getExtractInfo,
  extractDataset,
  removeExtract,
  updateExtractRefresh,
  validateCalcExpression,
}

export type { UploadFile } from './dataset-file.service'

export const datasetService = {
  list,
  getById,
  create,
  update,
  remove,
  previewSql,
  execute,
  query,
  fetchPage,
  batchQuery,
  distinctValues,
  uploadFile,
  replaceFileData,
  getExtractInfo,
  extractDataset,
  removeExtract,
  updateExtractRefresh,
  validateCalcExpression,
}
