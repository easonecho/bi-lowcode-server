/**
 * ============================================================================
 * 数据集列级权限 (字段隐藏) Service
 * ============================================================================
 * 规则模型:
 *   ColumnPermission { subjectType: all|role|user|dept, fields: string[] }
 *   - 命中当前用户的多条规则取并集: 任一规则隐藏该字段即隐藏
 *   - 仅 enabled 且命中当前用户的规则生效
 *   - 无命中规则 = 不隐藏
 *
 * 数据隔离:
 *   所有查询均带 tenantId; 数据集的可见性沿用 ensureDataScope。
 * ============================================================================
 */

import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { getTenantId, getRequestContext, ensureTenantScope } from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { invalidateDatasetCache } from '../../utils/cache'
import { buildMetaKey, cachedMetadata, invalidateDatasetMetadata } from '../../utils/metadata-cache'
import { isSubjectApplicable, type SubjectContext } from '../../utils/row-permission'
import { normalizeDeniedFieldList } from '../../utils/column-permission'
import logger from '../../utils/logger'

export interface ColumnPermissionInput {
  name: string
  subjectType: 'all' | 'role' | 'user' | 'dept'
  subjectId?: number | null
  fields: string[]
  enabled?: boolean
  priority?: number
}

/** 校验数据集存在 / 租户 / 数据范围 */
async function assertDataset(datasetId: number) {
  const ds = await prisma.dataset.findUnique({
    where: { id: datasetId },
    select: { id: true, name: true, type: true, tenantId: true, creatorId: true, deleted: true },
  })
  if (!ds || ds.deleted) throw BizException.notFound(ErrorCode.DATASET_NOT_FOUND)
  ensureTenantScope(ds)
  await ensureDataScope(ds)
  return ds
}

/** 取规则归属校验 (同一数据集、当前租户、未删除) */
async function assertRuleRecord(datasetId: number, ruleId: number) {
  const rule = await prisma.columnPermission.findUnique({ where: { id: ruleId } })
  if (!rule || rule.deleted || rule.datasetId !== datasetId) {
    throw BizException.notFound(ErrorCode.NOT_FOUND)
  }
  ensureTenantScope(rule)
  return rule
}

/** 校验适用对象与隐藏字段 */
function validateInput(input: ColumnPermissionInput): string[] {
  if (input.subjectType === 'all') {
    if (input.subjectId !== undefined && input.subjectId !== null) {
      throw new BizException(ErrorCode.PARAM_ERROR, '适用对象为「全员」时无需指定对象 ID')
    }
  } else if (input.subjectId === undefined || input.subjectId === null) {
    throw new BizException(ErrorCode.PARAM_ERROR, '请选择规则适用的用户/角色/部门')
  }
  return normalizeDeniedFieldList(input.fields)
}

/** JSON 字段兜底 (防止历史脏数据导致整条查询失败) */
function normalizeFields(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
}

/** 规则列表 */
export async function list(datasetId: number) {
  await assertDataset(datasetId)
  return prisma.columnPermission.findMany({
    where: { datasetId, tenantId: getTenantId(), deleted: false },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
  })
}

/** 新增规则 */
export async function create(datasetId: number, input: ColumnPermissionInput) {
  const ds = await assertDataset(datasetId)
  const fields = validateInput(input)

  const rule = await prisma.columnPermission.create({
    data: {
      datasetId,
      name: input.name,
      subjectType: input.subjectType,
      subjectId: input.subjectType === 'all' ? null : (input.subjectId ?? null),
      fields: fields as any,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      tenantId: getTenantId(),
      createBy: getRequestContext()?.username || 'system',
    },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId: rule.id }, '新增列级权限规则')
  return rule
}

/** 更新规则 */
export async function update(datasetId: number, ruleId: number, input: ColumnPermissionInput) {
  const ds = await assertDataset(datasetId)
  await assertRuleRecord(datasetId, ruleId)
  const fields = validateInput(input)

  const rule = await prisma.columnPermission.update({
    where: { id: ruleId },
    data: {
      name: input.name,
      subjectType: input.subjectType,
      subjectId: input.subjectType === 'all' ? null : (input.subjectId ?? null),
      fields: fields as any,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      updateBy: getRequestContext()?.username || 'system',
    },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId }, '更新列级权限规则')
  return rule
}

/** 删除规则 (逻辑删除) */
export async function remove(datasetId: number, ruleId: number) {
  const ds = await assertDataset(datasetId)
  await assertRuleRecord(datasetId, ruleId)
  await prisma.columnPermission.update({
    where: { id: ruleId },
    data: { deleted: true, updateBy: getRequestContext()?.username || 'system' },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId }, '删除列级权限规则')
}

/**
 * 🔑 取当前用户对指定数据集生效的「隐藏字段」集合
 * - 命中规则取并集
 * - 匿名上下文 (公开分享) 仅命中「全员」规则
 */
export async function loadEffectiveColumnDeniedFields(datasetId: number): Promise<Set<string>> {
  const ctx = getRequestContext()
  const tenantId = getTenantId()
  if (!ctx) return new Set()

  const roleIds = ctx.roleIds && ctx.roleIds.length > 0 ? ctx.roleIds : [ctx.roleId]
  const cacheKey = buildMetaKey('ds', tenantId, datasetId, 'cols', ctx.userId, roleIds.join('_'))

  // 缓存字符串数组, 每次返回新的 Set, 避免调用方修改缓存对象
  const deniedFields = await cachedMetadata<string[]>(cacheKey, async () => {
    const candidates = await prisma.columnPermission.findMany({
      where: { datasetId, tenantId, deleted: false, enabled: true },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    })
    if (candidates.length === 0) return []

    let deptId: number | null = null
    if (candidates.some((r) => r.subjectType === 'dept')) {
      const user = await prisma.user.findUnique({
        where: { id: ctx.userId },
        select: { deptId: true },
      })
      deptId = user?.deptId ?? null
    }

    const subjectContext: SubjectContext = {
      userId: ctx.userId,
      roleIds,
      deptId,
    }

    const denied = new Set<string>()
    for (const rule of candidates) {
      if (!isSubjectApplicable(rule, subjectContext)) continue
      for (const field of normalizeFields(rule.fields)) denied.add(field)
    }
    return [...denied]
  })

  return new Set(deniedFields)
}

export const columnPermissionService = {
  list,
  create,
  update,
  remove,
  loadEffectiveColumnDeniedFields,
}
