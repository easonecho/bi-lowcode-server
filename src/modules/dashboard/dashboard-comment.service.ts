/**
 * ============================================================================
 * 看板协作评论 Service
 * ============================================================================
 * 评论可针对整个看板 (componentId=null) 或画布中的某个组件 (componentId)
 * - 读取: 需具备 dashboard:view 且看板在租户/数据范围内可见
 * - 发表: 需具备 dashboard:view (登录协作者即可评论)
 * - 编辑/删除/标记解决: 仅作者本人或管理员
 * ============================================================================
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { parsePagination, paginate } from '../../utils/paginate'
import {
  getTenantId,
  ensureTenantScope,
  getRoleIds,
  getAuditUsername,
} from '../../utils/request-context'
import { ensureDataScope } from '../../utils/data-scope'
import { getRoleInfo } from '../../utils/role-cache'
import { ADMIN_ROLE_CODE } from '../../middleware/role'
import logger from '../../utils/logger'
import { findComponentInLayout, canManageComment } from './dashboard-comment.helpers'
import type {
  ListDashboardCommentQuery,
  CreateDashboardCommentInput,
  UpdateDashboardCommentInput,
} from './dashboard-comment.dto'

/** 评论作者字段 (与前端评论面板展示对齐) */
const creatorSelect = {
  select: { id: true, username: true, nickname: true, avatar: true },
}

/** 读取看板并校验租户 / 数据范围 (只需评论相关字段) */
async function getDashboardOrThrow(id: number) {
  const dashboard = await prisma.dashboard.findUnique({
    where: { id },
    select: { id: true, deleted: true, tenantId: true, creatorId: true, layout: true },
  })
  if (!dashboard || dashboard.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(dashboard)
  await ensureDataScope(dashboard)
  return dashboard
}

/** 读取评论并校验归属 / 逻辑删除 / 租户 */
async function getCommentOrThrow(dashboardId: number, commentId: number) {
  const comment = await prisma.dashboardComment.findUnique({ where: { id: commentId } })
  if (!comment || comment.deleted || comment.dashboardId !== dashboardId) {
    throw BizException.notFound(ErrorCode.DASHBOARD_COMMENT_NOT_FOUND)
  }
  ensureTenantScope(comment)
  return comment
}

/** 当前用户是否管理员 (角色编码 ADMIN 或通配权限 '*') */
async function isCurrentUserAdmin(): Promise<boolean> {
  const roles = await Promise.all(getRoleIds().map((id) => getRoleInfo(id)))
  return roles.some(
    (r) => !r.deleted && (r.code === ADMIN_ROLE_CODE || r.permissions.includes('*')),
  )
}

/**
 * 评论列表 (分页)
 * - componentId 不传: 返回全部评论
 * - componentId 传空串: 仅看板整体评论
 * - componentId 传具体值: 仅该组件评论
 */
export async function list(dashboardId: number, query: ListDashboardCommentQuery) {
  await getDashboardOrThrow(dashboardId)
  const { page, pageSize, skip, take } = parsePagination(query)
  const where: Record<string, unknown> = {
    dashboardId,
    deleted: false,
    tenantId: getTenantId(),
  }
  if (query.componentId !== undefined) {
    where.componentId = query.componentId === '' ? null : query.componentId
  }
  if (query.resolved !== undefined) where.resolved = Boolean(query.resolved)

  return paginate(prisma.dashboardComment as any, {
    where,
    include: { creator: creatorSelect },
    // 未解决优先, 同一状态内按最新发表排序
    orderBy: [{ resolved: 'asc' }, { createdAt: 'desc' }],
    page,
    pageSize,
    skip,
    take,
  })
}

/** 发表评论 */
export async function create(
  dashboardId: number,
  input: CreateDashboardCommentInput,
  creatorId: number,
) {
  const dashboard = await getDashboardOrThrow(dashboardId)
  const componentId = input.componentId || null
  // 组件评论必须指向当前看板 layout 中真实存在的组件, 避免产生无法定位的孤立评论
  if (componentId && !findComponentInLayout(dashboard.layout, componentId)) {
    throw BizException.paramError('评论目标组件不存在或已被删除')
  }

  const comment = await prisma.dashboardComment.create({
    data: {
      dashboardId,
      componentId,
      content: input.content,
      creatorId,
      createBy: getAuditUsername(),
      tenantId: getTenantId(),
    },
    include: { creator: creatorSelect },
  })
  logger.info({ dashboardId, commentId: comment.id, componentId }, '发表看板评论')
  return comment
}

/** 编辑评论内容 / 标记已解决 (作者或管理员) */
export async function update(
  dashboardId: number,
  commentId: number,
  input: UpdateDashboardCommentInput,
  userId: number,
) {
  await getDashboardOrThrow(dashboardId)
  const comment = await getCommentOrThrow(dashboardId, commentId)
  if (!canManageComment(comment, userId, await isCurrentUserAdmin())) {
    throw new BizException(ErrorCode.DASHBOARD_COMMENT_FORBIDDEN, undefined, 403)
  }

  const data: Record<string, unknown> = { updateBy: getAuditUsername() }
  if (input.content !== undefined) data.content = input.content
  if (input.resolved !== undefined) data.resolved = input.resolved

  const updated = await prisma.dashboardComment.update({
    where: { id: commentId },
    data,
    include: { creator: creatorSelect },
  })
  logger.info({ dashboardId, commentId }, '更新看板评论')
  return updated
}

/** 删除评论 (逻辑删除, 作者或管理员) */
export async function remove(dashboardId: number, commentId: number, userId: number) {
  await getDashboardOrThrow(dashboardId)
  const comment = await getCommentOrThrow(dashboardId, commentId)
  if (!canManageComment(comment, userId, await isCurrentUserAdmin())) {
    throw new BizException(ErrorCode.DASHBOARD_COMMENT_FORBIDDEN, undefined, 403)
  }
  await prisma.dashboardComment.update({
    where: { id: commentId },
    data: { deleted: true, updateBy: getAuditUsername() },
  })
  logger.info({ dashboardId, commentId }, '删除看板评论')
}

export const dashboardCommentService = {
  list,
  create,
  update,
  remove,
}
