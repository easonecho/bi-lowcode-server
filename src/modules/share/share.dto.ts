/**
 * 看板分享模块 DTO
 */
import { z } from 'zod'
import { idParamSchema } from '../../middleware/validate'
import {
  datasetQueryBodySchema,
  datasetDistinctBodySchema,
  rowConditionSchema,
} from '../dataset/dataset.dto'

export const createShareSchema = idParamSchema.extend({
  body: z.object({
    password: z.string().min(1).max(100).optional(),
    expiresInHours: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 365)
      .optional(),
  }),
})

export const verifyShareSchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
  }),
  body: z.object({
    password: z.string().min(1).max(100).optional(),
  }),
})

export const publicShareSchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
  }),
})

/** 公开数据集取数 (分享页/嵌入页匿名调用) */
export const publicDatasetExecuteSchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
    datasetId: z.coerce.number().int().positive(),
  }),
  body: z
    .object({
      password: z.string().min(1).max(100).optional(),
      limit: z.coerce.number().int().min(1).max(10000).optional(),
    })
    .optional()
    .default({}),
})

/** 公开数据集服务端分页 (分享页/嵌入页表格使用) */
export const publicDatasetPageSchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
    datasetId: z.coerce.number().int().positive(),
  }),
  body: z
    .object({
      password: z.string().min(1).max(100).optional(),
      offset: z.coerce.number().int().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
      params: z.record(z.string(), z.any()).optional(),
      sortBy: z.string().max(100).optional(),
      sortOrder: z.enum(['asc', 'desc']).optional(),
      filters: z.array(rowConditionSchema).max(20).optional(),
      withTotal: z.coerce.boolean().optional(),
    })
    .optional()
    .default({}),
})

/** 公开数据集筛选候选值 (分享页/嵌入页筛选器使用) */
export const publicDatasetDistinctSchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
    datasetId: z.coerce.number().int().positive(),
  }),
  body: datasetDistinctBodySchema.extend({
    password: z.string().min(1).max(100).optional(),
  }),
})

/** 公开数据集聚合查询 (分享页/嵌入页匿名调用) */
export const publicDatasetQuerySchema = z.object({
  params: z.object({
    token: z.string().min(1).max(64),
    datasetId: z.coerce.number().int().positive(),
  }),
  body: datasetQueryBodySchema.extend({
    password: z.string().min(1).max(100).optional(),
  }),
})
