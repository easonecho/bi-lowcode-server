/**
 * 仪表板模板模块 Service (P2-3)
 * - 模板 CRUD (租户隔离 + 逻辑删除)
 * - isSystem 字段区分预置模板与用户模板
 *   - 预置模板 (isSystem=true): 仅允许 apply, 不允许 update/remove
 *   - 用户模板 (isSystem=false): 完整 CRUD
 * - saveAsTemplate: 将已有仪表板布局保存为用户模板 (isSystem=false)
 * - applyTemplate: 基于模板创建新仪表板 (复制 layout, 不复制图表关联)
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { getTenantId, ensureTenantScope, getAuditUsername } from '../../utils/request-context'
import { signUploadUrl, signUploadUrlsDeep } from '../../utils/upload-url'
import type {
  CreateDashboardTemplateInput,
  UpdateDashboardTemplateInput,
  SaveAsTemplateInput,
  ApplyTemplateInput,
} from './dashboard-template.dto'

/**
 * 对模板输出中的 layout / thumbnail 做上传地址签名
 * - 只影响响应, 不写回数据库
 */
function signTemplateAssets<T>(t: T): T {
  if (!t || typeof t !== 'object') return t
  const target = t as Record<string, unknown>
  target.layout = signUploadUrlsDeep(target.layout)
  if (typeof target.thumbnail === 'string') {
    target.thumbnail = signUploadUrl(target.thumbnail)
  }
  return t
}

/**
 * 查询模板列表
 * @param category 分类过滤 (可选)
 * @param isSystem 是否系统预置模板过滤 (可选, true=仅预置, false=仅用户, undefined=全部)
 */
export async function list(category?: string, isSystem?: boolean) {
  const where: any = { deleted: false, tenantId: getTenantId() }
  if (category) where.category = category
  if (isSystem !== undefined) where.isSystem = isSystem
  const rows = await prisma.dashboardTemplate.findMany({
    where,
    // 🔑 列表只需卡片摘要字段：排除整份 layout JSON（模板预览/应用时走详情接口）
    select: {
      id: true,
      name: true,
      description: true,
      thumbnail: true,
      category: true,
      isPublic: true,
      isSystem: true,
      creatorId: true,
      tenantId: true,
      createdAt: true,
      updatedAt: true,
      creator: { select: { id: true, username: true, nickname: true } },
    },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(signTemplateAssets)
}

/** 读取模板详情并做租户校验 (返回未签名数据, 供内部复用) */
async function loadTemplate(id: number) {
  const t = await prisma.dashboardTemplate.findUnique({
    where: { id },
    include: { creator: { select: { id: true, username: true, nickname: true } } },
  })
  if (!t || t.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_TEMPLATE_NOT_FOUND)
  ensureTenantScope(t)
  return t
}

export async function getById(id: number) {
  return signTemplateAssets(await loadTemplate(id))
}

export async function create(input: CreateDashboardTemplateInput, creatorId: number) {
  const tenantId = getTenantId()
  await ensureUniqueName(input.name, tenantId)
  const t = await prisma.dashboardTemplate.create({
    data: { ...input, creatorId, createBy: getAuditUsername(), tenantId } as any,
  })
  return signTemplateAssets(t)
}

export async function update(id: number, input: UpdateDashboardTemplateInput) {
  const t = await loadTemplate(id)
  // 🔒 预置模板禁止修改 (保护系统原始数据)，但允许更新缩略图快照
  if (t.isSystem) {
    if (input.thumbnail !== undefined) {
      const updated = await prisma.dashboardTemplate.update({
        where: { id },
        data: { thumbnail: input.thumbnail, updateBy: getAuditUsername() } as any,
      })
      return signTemplateAssets(updated)
    }
    throw new BizException(ErrorCode.DASHBOARD_TEMPLATE_IS_SYSTEM, '系统预置模板不可修改')
  }
  if (input.name) {
    const tenantId = getTenantId()
    const exists = await prisma.dashboardTemplate.findFirst({
      where: { name: input.name, deleted: false, tenantId, NOT: { id } },
    })
    if (exists) throw new BizException(ErrorCode.DASHBOARD_TEMPLATE_NAME_EXISTS, '模板名称已存在')
  }
  const updated = await prisma.dashboardTemplate.update({
    where: { id },
    data: { ...input, updateBy: getAuditUsername() } as any,
  })
  return signTemplateAssets(updated)
}

export async function remove(id: number) {
  const t = await loadTemplate(id)
  // 🔒 预置模板禁止删除 (保护系统原始数据)
  if (t.isSystem) {
    throw new BizException(ErrorCode.DASHBOARD_TEMPLATE_IS_SYSTEM, '系统预置模板不可删除')
  }
  await prisma.dashboardTemplate.update({ where: { id }, data: { deleted: true } })
}

/**
 * 从已有仪表板保存为模板 (仅保存 layout, 不复制图表关联)
 * 始终生成用户模板 (isSystem=false)
 */
export async function saveAsTemplate(
  dashboardId: number,
  input: SaveAsTemplateInput,
  creatorId: number,
) {
  const d = await prisma.dashboard.findUnique({ where: { id: dashboardId } })
  if (!d || d.deleted) throw BizException.notFound(ErrorCode.DASHBOARD_NOT_FOUND)
  ensureTenantScope(d)

  const tenantId = getTenantId()
  await ensureUniqueName(input.name, tenantId)

  return signTemplateAssets(
    await prisma.dashboardTemplate.create({
      data: {
        name: input.name,
        description: input.description,
        layout: d.layout ? JSON.parse(JSON.stringify(d.layout)) : undefined,
        thumbnail: input.thumbnail,
        category: input.category,
        isPublic: input.isPublic ?? true,
        isSystem: false, // 🔑 saveAsTemplate 始终生成用户模板
        creatorId,
        createBy: getAuditUsername(),
        tenantId,
      } as any,
    }),
  )
}

/**
 * 基于模板创建新仪表板
 * - 复制 layout (深拷贝), 状态强制为草稿, isPublic 由调用方决定
 * - 不复制图表关联 (模板仅保留布局结构)
 * - 系统预置模板与用户模板均可被 apply
 */
export async function applyTemplate(
  templateId: number,
  input: ApplyTemplateInput,
  creatorId: number,
) {
  const tpl = await loadTemplate(templateId)
  const tenantId = getTenantId()
  const d = await prisma.dashboard.create({
    data: {
      name: input.name,
      description: input.description,
      layout: tpl.layout ? JSON.parse(JSON.stringify(tpl.layout)) : undefined,
      status: 0, // 草稿
      isPublic: input.isPublic ?? false,
      creatorId,
      createBy: getAuditUsername(),
      tenantId,
    } as any,
  })
  return signTemplateAssets(d)
}

async function ensureUniqueName(name: string, tenantId: number) {
  const exists = await prisma.dashboardTemplate.findFirst({
    where: { name, deleted: false, tenantId },
  })
  if (exists) throw new BizException(ErrorCode.DASHBOARD_TEMPLATE_NAME_EXISTS, '模板名称已存在')
}

export const dashboardTemplateService = {
  list,
  getById,
  create,
  update,
  remove,
  saveAsTemplate,
  applyTemplate,
}
