/**
 * ============================================================================
 * 操作日志批量写入 (W3 写放大优化)
 * ============================================================================
 * 每个写请求一条 INSERT 会显著放大数据库写入压力。这里改为：
 *   - 内存缓冲 + 定时批量 createMany (默认 2s / 200 条)
 *   - 缓冲满时立即异步刷盘
 *   - 进程退出前 flush, 避免丢失最后一批审计日志
 *   - 批量失败时降级为逐条写入, 单条脏数据不会拖垮整批
 * ============================================================================
 */

import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma'
import logger from '../../utils/logger'

const FLUSH_INTERVAL_MS = 2000
const MAX_BUFFER_SIZE = 200

const buffer: Prisma.OperationLogCreateManyInput[] = []
let timer: ReturnType<typeof setTimeout> | null = null
/** 进行中的刷盘任务; 退出时先等待它完成, 避免最后一批日志丢失 */
let flushPromise: Promise<void> | null = null

function scheduleFlush(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void flushOperationLogs()
  }, FLUSH_INTERVAL_MS)
  // 不阻止进程退出; 退出时由 shutdown 显式 flush
  timer.unref?.()
}

/** 入队一条审计日志; 缓冲满时立即触发异步刷盘 */
export function enqueueOperationLog(entry: Prisma.OperationLogCreateManyInput): void {
  buffer.push(entry)
  if (buffer.length >= MAX_BUFFER_SIZE) {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    void flushOperationLogs()
    return
  }
  scheduleFlush()
}

async function writeBatch(batch: Prisma.OperationLogCreateManyInput[]): Promise<void> {
  try {
    await prisma.operationLog.createMany({ data: batch })
    return
  } catch (err: any) {
    logger.warn({ err: err?.message, count: batch.length }, '操作日志批量落库失败, 降级逐条写入')
  }

  // 降级: 逐条写入, 单条失败仅告警
  for (const entry of batch) {
    try {
      await prisma.operationLog.create({ data: entry as Prisma.OperationLogCreateInput })
    } catch (err: any) {
      logger.warn({ err: err?.message, path: entry.path }, '操作日志逐条落库失败')
    }
  }
}

/** 立即刷盘 (定时器触发 / 进程退出 / 测试使用) */
export async function flushOperationLogs(): Promise<void> {
  // 已有刷盘任务时先等待它完成, 再处理期间新入队的日志
  if (flushPromise) await flushPromise
  if (buffer.length === 0) return

  const batch = buffer.splice(0, buffer.length)
  flushPromise = writeBatch(batch).finally(() => {
    flushPromise = null
    // 刷盘期间又有新日志入队: 交给定时器继续处理
    if (buffer.length > 0) scheduleFlush()
  })
  return flushPromise
}

/** 当前待写入条数 (测试/监控用) */
export function pendingOperationLogCount(): number {
  return buffer.length
}
