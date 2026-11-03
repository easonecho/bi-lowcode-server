/**
 * ============================================================================
 * 数据集行级权限 (RLS) Service
 * ============================================================================
 * 规则模型:
 *   RowPermission { subjectType: all|role|user|dept, subjectId, conditions[] }
 *   - 条件内 AND, 多条规则 OR
 *   - 仅 enabled 且命中当前用户的规则生效
 *   - 无命中规则 = 不过滤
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
import {
  assertRule,
  isRuleApplicable,
  type RowCondition,
  type RowRule,
  type RowVars,
} from '../../utils/row-permission'
import logger from '../../utils/logger'

export interface RowPermissionInput {
  name: string
  subjectType: 'all' | 'role' | 'user' | 'dept'
  subjectId?: number | null
  conditions: RowCondition[]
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
  const rule = await prisma.rowPermission.findUnique({ where: { id: ruleId } })
  if (!rule || rule.deleted || rule.datasetId !== datasetId) {
    throw BizException.notFound(ErrorCode.NOT_FOUND)
  }
  ensureTenantScope(rule)
  return rule
}

/** 校验适用对象与条件 */
function validateInput(input: RowPermissionInput): void {
  if (input.subjectType === 'all') {
    if (input.subjectId !== undefined && input.subjectId !== null) {
      throw new BizException(ErrorCode.PARAM_ERROR, '适用对象为「全员」时无需指定对象 ID')
    }
  } else if (input.subjectId === undefined || input.subjectId === null) {
    throw new BizException(ErrorCode.PARAM_ERROR, '请选择规则适用的用户/角色/部门')
  }
  assertRule({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    conditions: input.conditions,
  })
}

/** JSON 条件兜底 (防止历史脏数据导致整条查询失败) */
function normalizeConditions(raw: unknown): RowCondition[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (c): c is RowCondition =>
      !!c &&
      typeof c === 'object' &&
      typeof (c as any).field === 'string' &&
      typeof (c as any).operator === 'string',
  )
}

/** 规则列表 */
export async function list(datasetId: number) {
  await assertDataset(datasetId)
  return prisma.rowPermission.findMany({
    where: { datasetId, tenantId: getTenantId(), deleted: false },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
  })
}

/** 新增规则 */
export async function create(datasetId: number, input: RowPermissionInput) {
  const ds = await assertDataset(datasetId)
  validateInput(input)

  const rule = await prisma.rowPermission.create({
    data: {
      datasetId,
      name: input.name,
      subjectType: input.subjectType,
      subjectId: input.subjectType === 'all' ? null : (input.subjectId ?? null),
      conditions: input.conditions as any,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      tenantId: getTenantId(),
      createBy: getRequestContext()?.username || 'system',
    },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId: rule.id }, '新增行级权限规则')
  return rule
}

/** 更新规则 */
export async function update(datasetId: number, ruleId: number, input: RowPermissionInput) {
  const ds = await assertDataset(datasetId)
  await assertRuleRecord(datasetId, ruleId)
  validateInput(input)

  const rule = await prisma.rowPermission.update({
    where: { id: ruleId },
    data: {
      name: input.name,
      subjectType: input.subjectType,
      subjectId: input.subjectType === 'all' ? null : (input.subjectId ?? null),
      conditions: input.conditions as any,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      updateBy: getRequestContext()?.username || 'system',
    },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId }, '更新行级权限规则')
  return rule
}

/** 删除规则 (逻辑删除) */
export async function remove(datasetId: number, ruleId: number) {
  const ds = await assertDataset(datasetId)
  await assertRuleRecord(datasetId, ruleId)
  await prisma.rowPermission.update({
    where: { id: ruleId },
    data: { deleted: true, updateBy: getRequestContext()?.username || 'system' },
  })
  invalidateDatasetCache(ds.tenantId, datasetId)
  invalidateDatasetMetadata(ds.tenantId, datasetId)
  logger.info({ datasetId, ruleId }, '删除行级权限规则')
}

/** 前端选择器数据: 角色 / 用户 / 部门 */
export async function getOptions() {
  const tenantId = getTenantId()
  const [roles, users, departments] = await Promise.all([
    prisma.role.findMany({
      where: { tenantId, deleted: false },
      select: { id: true, name: true, code: true },
      orderBy: { id: 'asc' },
    }),
    prisma.user.findMany({
      where: { tenantId, deleted: false },
      select: { id: true, username: true, nickname: true },
      orderBy: { id: 'asc' },
    }),
    prisma.department.findMany({
      where: { tenantId, deleted: false },
      select: { id: true, name: true },
      orderBy: { sort: 'asc' },
    }),
  ])
  return { roles, users, departments }
}

/**
 * 🔑 取当前用户对指定数据集生效的行级规则与变量
 * - 一次查询规则; 仅当存在部门规则时再查一次用户的 deptId
 * - 变量供 SQL 占位符 / 文件行过滤使用
 */
export async function loadEffectiveRowRules(
  datasetId: number,
): Promise<{ rules: RowRule[]; vars: RowVars }> {
  const ctx = getRequestContext()
  const tenantId = getTenantId()
  const emptyVars: RowVars = {
    userId: ctx?.userId ?? 0,
    username: ctx?.username,
    deptId: null,
    tenantId,
  }
  if (!ctx) return { rules: [], vars: emptyVars }

  // 规则集合与用户/角色相关: key 内含 userId + roleIds, 角色变化自然换 key
  const roleIds = ctx.roleIds && ctx.roleIds.length > 0 ? ctx.roleIds : [ctx.roleId]
  const cacheKey = buildMetaKey('ds', tenantId, datasetId, 'rls', ctx.userId, roleIds.join('_'))

  return cachedMetadata(cacheKey, async () => {
    const candidates = await prisma.rowPermission.findMany({
      where: { datasetId, tenantId, deleted: false, enabled: true },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    })
    if (candidates.length === 0) return { rules: [], vars: emptyVars }

    let deptId: number | null = null
    if (candidates.some((r) => r.subjectType === 'dept')) {
      const user = await prisma.user.findUnique({
        where: { id: ctx.userId },
        select: { deptId: true },
      })
      deptId = user?.deptId ?? null
    }

    const subjectContext = {
      userId: ctx.userId,
      roleIds,
      deptId,
    }
    const vars: RowVars = {
      userId: ctx.userId,
      username: ctx.username,
      deptId,
      tenantId,
    }

    const rules: RowRule[] = []
    for (const r of candidates) {
      const rule: RowRule = {
        subjectType: r.subjectType,
        subjectId: r.subjectId,
        conditions: normalizeConditions(r.conditions),
      }
      if (rule.conditions.length === 0) continue
      if (isRuleApplicable(rule, subjectContext)) rules.push(rule)
    }
    return { rules, vars }
  })
}

export const rowPermissionService = {
  list,
  create,
  update,
  remove,
  getOptions,
  loadEffectiveRowRules,
}
