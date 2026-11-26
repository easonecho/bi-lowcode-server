/**
 * 数据字典模块 DTO
 */
import { z } from 'zod'

const createDictBodySchema = z.object({
  type: z.string().trim().min(1).max(50),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(200).optional(),
  status: z.number().int().default(1),
})

const createDictItemBodySchema = z.object({
  dictId: z.number().int(),
  label: z.string().trim().min(1).max(100),
  value: z.string().trim().min(1).max(100),
  sort: z.number().int().default(0),
  status: z.number().int().default(1),
})

const updateDictBodySchema = createDictBodySchema.partial()
const updateDictItemBodySchema = createDictItemBodySchema.partial()

export const createDictSchema = z.object({ body: createDictBodySchema })

export const updateDictSchema = z.object({ body: updateDictBodySchema })

export const createDictItemSchema = z.object({ body: createDictItemBodySchema })

export const updateDictItemSchema = z.object({ body: updateDictItemBodySchema })

export type CreateDictInput = z.infer<typeof createDictBodySchema>
export type UpdateDictInput = z.infer<typeof updateDictBodySchema>
export type CreateDictItemInput = z.infer<typeof createDictItemBodySchema>
export type UpdateDictItemInput = z.infer<typeof updateDictItemBodySchema>
