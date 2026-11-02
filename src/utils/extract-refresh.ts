/**
 * 抽取模式定时刷新 - 纯函数判定 (P2-1)
 *
 * 与调度器解耦, 便于单测:
 *   - 启用开关 + cron 合法性
 *   - 同一分钟只触发一次
 */
import { isSameMinute, isValidCron, matchCron } from './cron'

export interface ExtractRefreshState {
  refreshEnabled: boolean
  refreshCron: string | null
  /** 最近一次自动刷新时间 (null = 从未自动刷新) */
  lastAutoRunAt: Date | null
}

/** 当前时刻是否应触发自动抽取 */
export function shouldRunExtract(state: ExtractRefreshState, now: Date): boolean {
  const cron = state.refreshCron?.trim()
  if (!state.refreshEnabled || !cron || !isValidCron(cron)) return false
  if (state.lastAutoRunAt && isSameMinute(state.lastAutoRunAt, now)) return false
  return matchCron(cron, now)
}
