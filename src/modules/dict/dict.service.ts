/**
 * 数据字典模块 Service
 */
import { prisma } from '../../config/prisma'
import { BizException } from '../../utils/biz-error'
import { ErrorCode } from '../../constants/error-code'
import { getTenantId } from '../../utils/request-context'
import type {
  CreateDictInput,
  UpdateDictInput,
  CreateDictItemInput,
  UpdateDictItemInput,
} from './dict.dto'

async function getOwnedDict(id: number) {
  const dict = await prisma.dict.findFirst({ where: { id, tenantId: getTenantId() } })
  if (!dict) throw new BizException(ErrorCode.NOT_FOUND, '字典不存在')
  return dict
}

async function getOwnedItem(id: number) {
  const item = await prisma.dictItem.findFirst({
    where: { id, dict: { tenantId: getTenantId() } },
  })
  if (!item) throw new BizException(ErrorCode.NOT_FOUND, '字典项不存在')
  return item
}

export async function list(keyword?: string) {
  const where: any = { tenantId: getTenantId() }
  if (keyword) {
    where.OR = [{ type: { contains: keyword } }, { name: { contains: keyword } }]
  }
  return prisma.dict.findMany({
    where,
    include: { _count: { select: { items: true } } },
    orderBy: { id: 'asc' },
  })
}

export async function getByType(type: string) {
  const dict = await prisma.dict.findFirst({
    where: { type, tenantId: getTenantId() },
    include: {
      items: {
        where: { status: 1 },
        orderBy: { sort: 'asc' },
      },
    },
  })
  if (!dict) throw new BizException(ErrorCode.NOT_FOUND, `字典类型 ${type} 不存在`)
  return dict
}

export async function create(input: CreateDictInput) {
  const tenantId = getTenantId()
  const exists = await prisma.dict.findFirst({ where: { type: input.type, tenantId } })
  if (exists) throw new BizException(ErrorCode.CONFLICT, `字典类型 ${input.type} 已存在`)
  return prisma.dict.create({ data: { ...input, tenantId } })
}

export async function update(id: number, input: UpdateDictInput) {
  await getOwnedDict(id)
  if (input.type) {
    const dup = await prisma.dict.findFirst({
      where: { type: input.type, tenantId: getTenantId() },
    })
    if (dup && dup.id !== id) {
      throw new BizException(ErrorCode.CONFLICT, `字典类型 ${input.type} 已存在`)
    }
  }
  return prisma.dict.update({ where: { id }, data: input })
}

export async function remove(id: number) {
  await getOwnedDict(id)
  await prisma.dictItem.deleteMany({ where: { dictId: id } })
  return prisma.dict.delete({ where: { id } })
}

// ---- DictItem ----

export async function listItems(dictId: number) {
  await getOwnedDict(dictId)
  return prisma.dictItem.findMany({
    where: { dictId },
    orderBy: { sort: 'asc' },
  })
}

export async function createItem(input: CreateDictItemInput) {
  await getOwnedDict(input.dictId)
  return prisma.dictItem.create({ data: input })
}

export async function updateItem(id: number, input: UpdateDictItemInput) {
  await getOwnedItem(id)
  return prisma.dictItem.update({ where: { id }, data: input })
}

export async function removeItem(id: number) {
  await getOwnedItem(id)
  return prisma.dictItem.delete({ where: { id } })
}

export default {
  list,
  getByType,
  create,
  update,
  remove,
  listItems,
  createItem,
  updateItem,
  removeItem,
}
