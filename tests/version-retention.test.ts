import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT,
  MAX_DASHBOARD_VERSION_RETENTION_COUNT,
  getDashboardVersionRetentionCount,
  selectVersionsToPrune,
} from '../src/utils/version-retention'

describe('getDashboardVersionRetentionCount', () => {
  it('缺省时回退默认份数', () => {
    expect(getDashboardVersionRetentionCount({})).toBe(
      DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT,
    )
  })

  it('读取环境变量并取整', () => {
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: '45' })).toBe(45)
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: '45.9' })).toBe(
      45,
    )
  })

  it('0 表示不限制', () => {
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: '0' })).toBe(0)
  })

  it('非法/负数回退默认, 超上限截断', () => {
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: '-5' })).toBe(
      DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT,
    )
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: 'abc' })).toBe(
      DEFAULT_DASHBOARD_VERSION_RETENTION_COUNT,
    )
    expect(getDashboardVersionRetentionCount({ DASHBOARD_VERSION_RETENTION_COUNT: '9999' })).toBe(
      MAX_DASHBOARD_VERSION_RETENTION_COUNT,
    )
  })
})

describe('selectVersionsToPrune', () => {
  // 按 versionNo 倒序, 最新在前
  const versions = Array.from({ length: 12 }, (_, index) => ({ id: 12 - index }))

  it('超出份数时清理最旧的版本', () => {
    expect(selectVersionsToPrune(versions, { maxCount: 10 })).toEqual([2, 1])
  })

  it('未超出份数时不清理', () => {
    expect(selectVersionsToPrune(versions, { maxCount: 12 })).toEqual([])
    expect(selectVersionsToPrune(versions, { maxCount: 20 })).toEqual([])
  })

  it('份数为 0 时不限制', () => {
    expect(selectVersionsToPrune(versions, { maxCount: 0 })).toEqual([])
  })

  it('受保护版本不参与清理', () => {
    expect(selectVersionsToPrune(versions, { maxCount: 10, keepIds: [2] })).toEqual([1])
  })
})
