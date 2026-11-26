/**
 * 数据导出模块 DTO
 */
import { z } from 'zod'
import { idParamSchema } from '../../middleware/validate'

export const exportDatasetSchema = idParamSchema.extend({
  body: z
    .object({
      limit: z.coerce.number().int().min(1).max(100000).optional().default(50000),
      filename: z.string().max(255).optional(),
    })
    .optional(),
})

/** 画布 PDF 导出: 前端传入 PNG data URL, 服务端排版为 PDF */
export const exportDashboardPdfSchema = z.object({
  body: z.object({
    name: z.string().max(100).optional(),
    image: z
      .string()
      .min(32)
      .max(9_500_000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, '图片格式必须为 PNG data URL'),
  }),
})

export const exportChartSchema = idParamSchema.extend({
  body: z
    .object({
      limit: z.coerce.number().int().min(1).max(50000).optional().default(10000),
      filename: z.string().max(255).optional(),
    })
    .optional(),
})
