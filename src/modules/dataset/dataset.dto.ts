/**
 * ============================================================================
 * 数据集模块 DTO
 * P2 增强: 添加参数化查询 (params) + 字段配置 (fields 增强)
 * ============================================================================
 */

import { z } from 'zod'
import { paginationSchema, idParamSchema } from '../../middleware/validate'
import { MAX_QUERY_LIMIT, DISTINCT_DEFAULT_LIMIT, DISTINCT_MAX_LIMIT } from './dataset-helpers'

/** 参数定义 (参数化查询) */
export const paramDefSchema = z.object({
  name: z.string().min(1).max(50),
  label: z.string().max(100).optional(),
  type: z.enum(['string', 'number', 'date', 'datetime', 'boolean']),
  defaultValue: z.any().optional(),
  required: z.boolean().optional().default(false),
})

/** 字段显示格式 (语义层: 数值/货币/百分比等展示规则) */
export const fieldFormatSchema = z.object({
  type: z.enum(['number', 'currency', 'percent', 'date', 'text']).optional(),
  /** 小数位 (0-6) */
  decimals: z.coerce.number().int().min(0).max(6).optional(),
  /** 前缀, 货币默认 ¥ */
  prefix: z.string().max(20).optional(),
  /** 后缀, 百分比默认 % */
  suffix: z.string().max(20).optional(),
})

/** 字段配置 (别名/类型/计算字段 + 语义元数据) */
export const fieldDefSchema = z.object({
  name: z.string().min(1).max(100),
  alias: z.string().max(100).optional(),
  type: z.enum(['string', 'number', 'date', 'datetime', 'boolean']).optional(),
  visible: z.boolean().optional().default(true),
  computed: z.boolean().optional().default(false),
  expression: z.string().max(1000).optional(),
  /** 语义角色: dimension=维度(分组), measure=度量(指标) */
  role: z.enum(['dimension', 'measure']).optional(),
  /** 度量默认聚合方式 (none=不聚合) */
  defaultAggregate: z
    .enum(['none', 'sum', 'avg', 'count', 'countDistinct', 'max', 'min'])
    .optional(),
  /** 显示格式 */
  format: fieldFormatSchema.optional(),
})

/** 计算字段表达式校验 */
export const validateCalcExpressionSchema = z.object({
  body: z.object({
    expression: z.string().min(1, '表达式不能为空').max(1000),
    /** 可选: 提供数据集已有字段名列表, 额外校验表达式引用的字段是否存在 */
    fields: z.array(z.string().max(100)).max(500).optional(),
  }),
})

export const listDatasetSchema = paginationSchema.extend({
  query: paginationSchema.shape.query.extend({
    datasourceId: z.coerce.number().int().positive().optional(),
  }),
})

export const createDatasetSchema = z.object({
  body: z.object({
    name: z.string().min(1, '名称不能为空').max(100),
    description: z.string().max(500).optional(),
    datasourceId: z.coerce.number().int().positive('数据源 ID 无效'),
    sql: z.string().min(1, 'SQL 不能为空'),
    fields: z.array(fieldDefSchema).optional(),
    params: z.array(paramDefSchema).optional(),
    cacheEnabled: z.coerce.boolean().optional(),
    cacheTtl: z.coerce.number().int().min(0).optional(),
  }),
})

export const updateDatasetSchema = idParamSchema.extend({
  body: z
    .object({
      name: z.string().min(1).max(100).optional(),
      description: z.string().max(500).optional(),
      datasourceId: z.coerce.number().int().positive().optional(),
      sql: z.string().min(1).optional(),
      fields: z.array(fieldDefSchema).optional(),
      params: z.array(paramDefSchema).optional(),
      cacheEnabled: z.coerce.boolean().optional(),
      cacheTtl: z.coerce.number().int().min(0).optional(),
    })
    .refine((d) => Object.keys(d).length > 0, '至少提供一个字段'),
})

export const previewDatasetSchema = z.object({
  body: z.object({
    sql: z.string().min(1, 'SQL 不能为空'),
    datasourceId: z.coerce.number().int().positive(),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
    params: z.record(z.string(), z.any()).optional(),
  }),
})

export const executeDatasetSchema = idParamSchema.extend({
  body: z
    .object({
      limit: z.coerce.number().int().min(1).max(10000).optional(),
      params: z.record(z.string(), z.any()).optional(),
    })
    .optional(),
})

/** 抽取模式定时刷新配置 */
export const updateExtractRefreshSchema = idParamSchema.extend({
  body: z.object({
    enabled: z.boolean(),
    cron: z.string().trim().max(50).optional(),
  }),
})

// ============================================================================
// 行级数据权限 (RLS)
// ============================================================================

export const rowConditionSchema = z.object({
  field: z.string().min(1).max(100),
  operator: z.enum([
    'eq',
    'ne',
    'gt',
    'gte',
    'lt',
    'lte',
    'in',
    'notIn',
    'like',
    'isNull',
    'notNull',
    'between',
  ]),
  value: z.unknown().optional(),
})

/** 服务端分页取行 (表格组件使用) */
export const pageDatasetSchema = idParamSchema.extend({
  body: z
    .object({
      offset: z.coerce.number().int().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
      params: z.record(z.string(), z.any()).optional(),
      sortBy: z.string().max(100).optional(),
      sortOrder: z.enum(['asc', 'desc']).optional(),
      /** 联动/全局筛选条件 (字段使用展示名) */
      filters: z.array(rowConditionSchema).max(20).optional(),
      withTotal: z.coerce.boolean().optional(),
    })
    .optional(),
})

const rowPermissionBodySchema = z
  .object({
    name: z.string().min(1, '规则名称不能为空').max(100),
    subjectType: z.enum(['all', 'role', 'user', 'dept']),
    subjectId: z.coerce.number().int().positive().nullable().optional(),
    conditions: z.array(rowConditionSchema).min(1, '至少需要一个条件').max(20),
    enabled: z.coerce.boolean().optional(),
    priority: z.coerce.number().int().min(0).max(9999).optional(),
  })
  .refine((d) => d.subjectType === 'all' || (d.subjectId !== undefined && d.subjectId !== null), {
    message: '请选择规则适用的用户/角色/部门',
    path: ['subjectId'],
  })

export const createRowPermissionSchema = z.object({
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: rowPermissionBodySchema,
})

export const updateRowPermissionSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive(),
    ruleId: z.coerce.number().int().positive(),
  }),
  body: rowPermissionBodySchema,
})

export const rowPermissionParamsSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive(),
    ruleId: z.coerce.number().int().positive(),
  }),
})

// ============================================================================
// 列级权限 (字段隐藏)
// ============================================================================

const columnPermissionBodySchema = z
  .object({
    name: z.string().min(1, '规则名称不能为空').max(100),
    subjectType: z.enum(['all', 'role', 'user', 'dept']),
    subjectId: z.coerce.number().int().positive().nullable().optional(),
    /** 被隐藏的字段名 (数据集字段展示名/原始列名) */
    fields: z.array(z.string().min(1).max(100)).min(1, '至少选择一个字段').max(200),
    enabled: z.coerce.boolean().optional(),
    priority: z.coerce.number().int().min(0).max(9999).optional(),
  })
  .refine((d) => d.subjectType === 'all' || (d.subjectId !== undefined && d.subjectId !== null), {
    message: '请选择规则适用的用户/角色/部门',
    path: ['subjectId'],
  })

export const createColumnPermissionSchema = z.object({
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: columnPermissionBodySchema,
})

export const updateColumnPermissionSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive(),
    ruleId: z.coerce.number().int().positive(),
  }),
  body: columnPermissionBodySchema,
})

export const columnPermissionParamsSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive(),
    ruleId: z.coerce.number().int().positive(),
  }),
})

// ============================================================================
// 聚合下推 (POST /api/datasets/:id/query)
// ============================================================================

const aggregateFnSchema = z.enum(['sum', 'avg', 'count', 'countDistinct', 'max', 'min'])

const aggregateMetricSchema = z.object({
  field: z.string().min(1).max(100).optional(),
  aggregate: aggregateFnSchema,
  alias: z.string().min(1).max(100).optional(),
})

/** 聚合查询请求体 (公开分享路由会在此基础上追加 password) */
export const datasetQueryBodySchema = z.object({
  groupBy: z.array(z.string().min(1).max(100)).max(10).optional().default([]),
  metrics: z.array(aggregateMetricSchema).min(1, '至少需要一个聚合指标').max(20),
  filters: z.array(rowConditionSchema).max(20).optional().default([]),
  orderBy: z
    .object({
      field: z.string().min(1).max(100),
      direction: z.enum(['asc', 'desc']).optional(),
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(10000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  params: z.record(z.string(), z.any()).optional(),
})

export const queryDatasetSchema = idParamSchema.extend({
  body: datasetQueryBodySchema,
})

// ============================================================================
// 筛选候选值 (POST /api/datasets/:id/distinct)
// ============================================================================

/** 筛选器候选值请求体 (公开分享路由会在此基础上追加 password) */
export const datasetDistinctBodySchema = z.object({
  field: z.string().min(1, '筛选字段不能为空').max(100),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(DISTINCT_MAX_LIMIT)
    .optional()
    .default(DISTINCT_DEFAULT_LIMIT),
  search: z.string().max(100).optional(),
  params: z.record(z.string(), z.any()).optional(),
})

export const datasetDistinctSchema = idParamSchema.extend({
  body: datasetDistinctBodySchema,
})

// ============================================================================
// 批量取数 (POST /api/datasets/batch-query)
// ============================================================================

/**
 * 批量取数请求体。
 * 看板首屏通常有 10~20 个图表，逐图表请求会重复执行鉴权、租户上下文与元数据查询；
 * 合并成一次请求后，后端可复用请求上下文与元数据缓存。
 */
export const batchDatasetSchema = z.object({
  body: z.object({
    items: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({
            /** 客户端标识 (可选)，用于自行对应请求与响应 */
            key: z.string().max(100).optional(),
            kind: z.literal('execute'),
            datasetId: z.coerce.number().int().positive(),
            limit: z.coerce.number().int().min(1).max(MAX_QUERY_LIMIT).optional(),
            params: z.record(z.string(), z.any()).optional(),
          }),
          z.object({
            key: z.string().max(100).optional(),
            kind: z.literal('query'),
            datasetId: z.coerce.number().int().positive(),
            query: datasetQueryBodySchema,
          }),
          z.object({
            key: z.string().max(100).optional(),
            kind: z.literal('page'),
            datasetId: z.coerce.number().int().positive(),
            page: pageDatasetSchema.shape.body.unwrap().optional(),
          }),
        ]),
      )
      .min(1, '至少需要一个取数项')
      .max(20, '单次最多 20 个取数项')
      .refine(
        (items) => {
          const keys = items
            .map((item) => item.key)
            .filter((key): key is string => typeof key === 'string' && key !== '')
          return new Set(keys).size === keys.length
        },
        { message: '批量取数项 key 不能重复' },
      ),
  }),
})

export type CreateDatasetInput = z.infer<typeof createDatasetSchema>['body']
export type UpdateDatasetInput = z.infer<typeof updateDatasetSchema>['body']
export type PreviewDatasetInput = z.infer<typeof previewDatasetSchema>['body']
export type ParamDef = z.infer<typeof paramDefSchema>
export type FieldDef = z.infer<typeof fieldDefSchema>
export type DatasetDistinctInput = z.infer<typeof datasetDistinctSchema>['body']
/** 批量取数请求体 / 单项类型 */
export type BatchDatasetInput = z.infer<typeof batchDatasetSchema>['body']
export type BatchDatasetItem = BatchDatasetInput['items'][number]
/** 字段显示格式 (语义层) */
export type FieldFormat = z.infer<typeof fieldFormatSchema>
