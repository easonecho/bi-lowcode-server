/**
 * ============================================================================
 * 看板版本管理 Service
 * ============================================================================
 * - 快照内容: 看板自身的画布配置 (name/description/layout/thumbnail/status/isPublic/groupId)
 *   画布组件全部持久化在 dashboard.layout 中, 因此快照可完整还原编辑器视图
 * - 恢复: 先自动备份当前配置版本 (防止误操作丢失), 再用目标快照覆盖看板
 * - 版本号: 同一看板内自增 (versionNo), 与 dashboardId 组成唯一键
 * ============================================================================
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import { prismaTransaction } from '../../utils/base-service'
import { getTenantId, ensureTenantScope, getAuditUsername } from '../../utils/request-context'
import { buildDataScopeWhere, ensureDataScope } from '../../utils/data-scope'
import logger from '../../utils/logger'
import { signUploadUrl, signUploadUrlsDeep } from '../../utils/upload-url'
import {
  getDashboardVersionRetentionCount,
  selectVersionsToPrune,
} from '../../utils/version-retention'
import type { CreateVersionInput } from './dashboard-version.dto'

/** 对版本快照 / 看板输出中的上传地址签名 (只影响响应, 不写回数据库) */
function signVersionAssets<T>(v: T): T {
  if (!v || typeof v !== 'object') return v
  const target = v as Record<string, unknown>
  if ('snapshot' in target) target.snapshot = signUploadUrlsDeep(target.snapshot)
  if ('layout' in target) target.layout = signUploadUrlsDeep(target.layout)
  if (typeof target.thumbnail === 'string') target.thumbnail = signUploadUrl(target.thumbnail)
  return v
}

/** 列表返回字段 (不返回 snapshot, 避免大字段拖慢列表) */
const versionListSelect = {
  id: true,
  dashboardId: true,
  versionNo: true,
  name: true,
  remark: true,
  creatorId: true,
  createdAt: true,
  creator: { select: { id: true, username: true, nickname: true } },
}

/** 快照结构 (存入 dashboard_versions.snapshot) */
export interface DashboardVersionSnapshot {
  name: string
  description: string | null
  layout: unknown
  thumbnail: string | null
  status: number
  isPublic: boolean
  groupId: number | null
  chartCount: number
  capturedAt: string
}

/** 读取看板并校验租户 / 数据范围 */
async function getDashboardOrThrow(id: number) {
  const dashboard = await prisma.dashboard.findUnique({
    where: { id },
    include: { _count: { select: { charts: true } } },
  })
  if (!dashboard || dashboard.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(dashboard)
  await ensureDataScope(dashboard)
  return dashboard
}

/** 由看板当前配置构建快照 (layout 深拷贝, 避免共享引用) */
function buildSnapshot(dashboard: any): DashboardVersionSnapshot {
  return {
    name: dashboard.name,
    description: dashboard.description ?? null,
    layout: dashboard.layout ? JSON.parse(JSON.stringify(dashboard.layout)) : null,
    thumbnail: dashboard.thumbnail ?? null,
    status: dashboard.status,
    isPublic: Boolean(dashboard.isPublic),
    groupId: dashboard.groupId ?? null,
    chartCount: dashboard._count?.charts ?? 0,
    capturedAt: new Date().toISOString(),
  }
}

/** 读取版本并校验归属 / 租户 */
async function getVersionOrThrow(dashboardId: number, versionId: number) {
  const version = await prisma.dashboardVersion.findUnique({ where: { id: versionId } })
  if (!version || version.deleted || version.dashboardId !== dashboardId) {
    throw BizException.notFound(ErrorCode.DASHBOARD_VERSION_NOT_FOUND)
  }
  ensureTenantScope(version)
  return version
}

/**
 * 按份数上限清理旧版本 (硬删除, 避免快照长期占用存储)
 * - 仅清理未删除版本, 软删除记录交由每日归档按时间清理
 * - 清理失败只记录日志, 不影响保存/恢复主流程
 */
async function pruneVersions(dashboardId: number, keepIds: number[] = []): Promise<number> {
  const maxCount = getDashboardVersionRetentionCount()
  if (maxCount <= 0) return 0
  try {
    const versions = await prisma.dashboardVersion.findMany({
      where: { dashboardId, deleted: false },
      orderBy: { versionNo: 'desc' },
      select: { id: true },
    })
    const ids = selectVersionsToPrune(versions, { maxCount, keepIds })
    if (ids.length === 0) return 0
    const { count } = await prisma.dashboardVersion.deleteMany({ where: { id: { in: ids } } })
    logger.info({ dashboardId, deleted: count, maxCount }, '看板版本保留策略清理完成')
    return count
  } catch (e) {
    logger.warn(
      { dashboardId, reason: e instanceof Error ? e.message : String(e), err: e },
      '看板版本保留策略清理失败',
    )
    return 0
  }
}

/** 版本列表 (分页) */
export async function listVersions(
  dashboardId: number,
  query: { page?: number; pageSize?: number; keyword?: string },
) {
  await getDashboardOrThrow(dashboardId)
  const { page, pageSize, skip, take } = parsePagination(query)
  const where: Record<string, unknown> = {
    dashboardId,
    deleted: false,
    tenantId: getTenantId(),
  }
  if (query.keyword) {
    where.OR = [{ name: { contains: query.keyword } }, { remark: { contains: query.keyword } }]
  }
  Object.assign(where, await buildDataScopeWhere())
  return paginate(prisma.dashboardVersion as any, {
    where,
    select: versionListSelect,
    orderBy: { versionNo: 'desc' },
    page,
    pageSize,
    skip,
    take,
  })
}

/** 版本详情 (含完整快照) */
export async function getVersion(dashboardId: number, versionId: number) {
  await getDashboardOrThrow(dashboardId)
  return signVersionAssets(await getVersionOrThrow(dashboardId, versionId))
}

/**
 * 手动保存版本 (生成当前看板配置快照)
 */
export async function createVersion(
  dashboardId: number,
  input: CreateVersionInput,
  creatorId: number,
) {
  const dashboard = await getDashboardOrThrow(dashboardId)
  const snapshot = buildSnapshot(dashboard)
  const tenantId = getTenantId()

  const version = await prismaTransaction(async (tx) => {
    const last = await tx.dashboardVersion.findFirst({
      where: { dashboardId },
      orderBy: { versionNo: 'desc' },
      select: { versionNo: true },
    })
    return tx.dashboardVersion.create({
      data: {
        dashboardId,
        versionNo: (last?.versionNo ?? 0) + 1,
        name: dashboard.name,
        remark: input.remark || null,
        snapshot: snapshot as any,
        creatorId,
        createBy: getAuditUsername(),
        tenantId,
      },
    })
  })
  const pruned = await pruneVersions(dashboardId)
  logger.info({ dashboardId, versionNo: version.versionNo, pruned }, '保存看板版本')
  return signVersionAssets(version)
}

/**
 * 恢复版本
 * 1. 自动备份当前配置 (remark 标记), 确保恢复动作本身也可回退
 * 2. 用目标快照覆盖看板名称/描述/画布/缩略图
 *    status / isPublic / groupId 保持当前值, 避免恢复旧版本意外改变发布状态
 */
export async function restoreVersion(dashboardId: number, versionId: number, creatorId: number) {
  const dashboard = await getDashboardOrThrow(dashboardId)
  const version = await getVersionOrThrow(dashboardId, versionId)
  const snapshot = version.snapshot as unknown as DashboardVersionSnapshot
  const tenantId = getTenantId()

  const result = await prismaTransaction(async (tx) => {
    // 1) 恢复前自动备份当前配置
    const last = await tx.dashboardVersion.findFirst({
      where: { dashboardId },
      orderBy: { versionNo: 'desc' },
      select: { versionNo: true },
    })
    const backup = await tx.dashboardVersion.create({
      data: {
        dashboardId,
        versionNo: (last?.versionNo ?? 0) + 1,
        name: dashboard.name,
        remark: `恢复前自动备份 (即将恢复 v${version.versionNo})`,
        snapshot: buildSnapshot(dashboard) as any,
        creatorId,
        createBy: getAuditUsername(),
        tenantId,
      },
    })

    // 2) 应用目标快照
    const updated = await tx.dashboard.update({
      where: { id: dashboardId },
      data: {
        name: snapshot.name || dashboard.name,
        description: snapshot.description ?? null,
        layout: snapshot.layout ? (JSON.parse(JSON.stringify(snapshot.layout)) as any) : null,
        thumbnail: snapshot.thumbnail ?? null,
        updateBy: getAuditUsername(),
      },
    })
    return { backupVersionNo: backup.versionNo, dashboard: updated }
  })

  // 目标版本可能因保留策略被清理, 需显式保护
  const pruned = await pruneVersions(dashboardId, [versionId])
  logger.info(
    {
      dashboardId,
      versionNo: version.versionNo,
      backupVersionNo: result.backupVersionNo,
      pruned,
    },
    '恢复看板版本',
  )
  return { ...result, dashboard: signVersionAssets(result.dashboard) }
}

/** 删除版本 (逻辑删除, 保留快照数据便于追溯) */
export async function removeVersion(dashboardId: number, versionId: number) {
  await getDashboardOrThrow(dashboardId)
  await getVersionOrThrow(dashboardId, versionId)
  await prisma.dashboardVersion.update({
    where: { id: versionId },
    data: { deleted: true, updateBy: getAuditUsername() },
  })
  logger.info({ dashboardId, versionId }, '删除看板版本')
}
