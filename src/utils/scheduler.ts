/**
 * ============================================================================
 * BI 低代码平台 - 定时任务调度器 (P2-4 增强)
 * ============================================================================
 * 基于 setInterval 的轻量级 cron 调度器, 每分钟检查一次数据库中 status=1 的任务。
 *
 * 设计取舍:
 *   - 不依赖 node-cron/agenda 等第三方库, 减少依赖。
 *   - 仅支持标准 5 段 cron 表达式 (分 时 日 月 周)。
 *   - 单进程 setInterval 驱动; 多实例通过 withLock('scheduler:tick') 保证每轮只有一方执行。
 *   - handler 为字符串, 仅记录日志表示执行了; 实际业务需注册 handler 注册表。
 * ============================================================================
 */
import { prisma } from '../config/prisma'
import logger from './logger'
import { matchCron } from './cron'
import { evaluateDueAlertRules } from '../modules/alert/alert.service'
import { evaluateDueReportSubscriptions } from '../modules/report/report.service'
import { runDueExtracts } from '../modules/dataset/dataset-extract.service'
import { runArchiveIfDue } from './archive-task'
import { recordSchedulerFailure } from './metrics'
import { withLock } from './distributed-lock'

let timer: NodeJS.Timeout | null = null

/** 调度锁 TTL: 单轮执行超时后自动释放, 避免实例崩溃造成死锁 */
const SCHEDULER_LOCK_TTL_MS = 5 * 60 * 1000

/** 检查并执行到期任务 (实际执行体) */
async function runTick(): Promise<void> {
  try {
    const tasks = await prisma.scheduledTask.findMany({
      where: { status: 1 },
    })
    const now = new Date()
    for (const task of tasks) {
      if (!matchCron(task.cron, now)) continue
      try {
        const result = `自动调度执行: ${task.handler}`
        await prisma.scheduledTask.update({
          where: { id: task.id },
          data: { lastRunAt: now, lastResult: result },
        })
        logger.info(
          { taskId: task.id, handler: task.handler, tenantId: task.tenantId },
          '定时任务自动执行',
        )
      } catch (e) {
        recordSchedulerFailure('task')
        logger.error(
          {
            module: 'scheduler',
            action: 'run_task',
            taskId: task.id,
            handler: task.handler,
            reason: e instanceof Error ? e.message : String(e),
            err: e,
          },
          '定时任务执行失败',
        )
      }
    }

    // 🔑 告警规则评估 (独立异常, 不影响定时任务调度)
    await evaluateDueAlertRules(now).catch((e) => {
      recordSchedulerFailure('alert')
      logger.error(
        {
          module: 'scheduler',
          action: 'evaluate_alert',
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '告警规则评估失败',
      )
    })

    // 🔑 抽取快照定时刷新 (独立异常, 不影响其他调度)
    await runDueExtracts(now).catch((e) => {
      recordSchedulerFailure('extract')
      logger.error(
        {
          module: 'scheduler',
          action: 'refresh_extract',
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '抽取快照定时刷新失败',
      )
    })

    // 🔑 定时报表订阅生成 (独立异常, 不影响其他调度)
    await evaluateDueReportSubscriptions(now).catch((e) => {
      recordSchedulerFailure('report')
      logger.error(
        {
          module: 'scheduler',
          action: 'evaluate_report',
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '定时报表订阅执行失败',
      )
    })

    // 🔑 日志/事件表归档清理 (每日一次, 内部按保留期分批删除)
    await runArchiveIfDue(now).catch((e) => {
      recordSchedulerFailure('archive')
      logger.error(
        {
          module: 'scheduler',
          action: 'archive',
          reason: e instanceof Error ? e.message : String(e),
          err: e,
        },
        '历史数据归档任务异常',
      )
    })
  } catch (e) {
    recordSchedulerFailure('scheduler')
    logger.error(
      {
        module: 'scheduler',
        action: 'tick',
        reason: e instanceof Error ? e.message : String(e),
        err: e,
      },
      '定时任务调度器检查失败',
    )
  }
}

/** 检查并执行到期任务 (多实例通过分布式锁串行化) */
async function checkAndRun(): Promise<void> {
  const { acquired } = await withLock('scheduler:tick', SCHEDULER_LOCK_TTL_MS, runTick)
  if (!acquired) {
    logger.debug('未获得调度锁, 跳过本轮 (其他实例正在执行)')
  }
}

/** 启动调度器 */
export function startScheduler(): void {
  if (timer) return
  // 每分钟检查一次
  timer = setInterval(() => {
    checkAndRun().catch((e) => logger.error({ err: e }, '调度器异常'))
  }, 60_000)
  logger.info('定时任务调度器已启动 (每 60 秒检查一次)')
}

/** 停止调度器 */
export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
    logger.info('定时任务调度器已停止')
  }
}
