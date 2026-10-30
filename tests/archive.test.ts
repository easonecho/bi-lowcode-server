import { describe, it, expect } from 'vitest'
import {
  buildArchivePlan,
  computeCutoff,
  formatDateKey,
  getArchiveRunHour,
  isArchiveEnabled,
  parsePositiveInt,
  parseRunHour,
  shouldRunDaily,
} from '../src/utils/archive'

const DAY_MS = 24 * 60 * 60 * 1000

describe('parsePositiveInt', () => {
  it('解析合法正整数', () => {
    expect(parsePositiveInt('30', 100)).toBe(30)
    expect(parsePositiveInt('30.9', 100)).toBe(30)
  })

  it('非法值回退默认值', () => {
    expect(parsePositiveInt(undefined, 100)).toBe(100)
    expect(parsePositiveInt('0', 100)).toBe(100)
    expect(parsePositiveInt('-5', 100)).toBe(100)
    expect(parsePositiveInt('abc', 100)).toBe(100)
  })
})

describe('parseRunHour', () => {
  it('合法 0-23 整点', () => {
    expect(parseRunHour('0')).toBe(0)
    expect(parseRunHour('23')).toBe(23)
  })

  it('越界值回退默认 3 点', () => {
    expect(parseRunHour('24')).toBe(3)
    expect(parseRunHour('-1')).toBe(3)
    expect(parseRunHour('x')).toBe(3)
    expect(parseRunHour(undefined)).toBe(3)
  })
})

describe('computeCutoff', () => {
  const now = new Date('2026-10-29T10:00:00.000Z')

  it('按保留天数向前推算截止时间', () => {
    expect(computeCutoff(now, 180).getTime()).toBe(now.getTime() - 180 * DAY_MS)
  })

  it('保留天数小于 1 时按 1 天处理, 防止误删全表', () => {
    expect(computeCutoff(now, 0).getTime()).toBe(now.getTime() - DAY_MS)
    expect(computeCutoff(now, -10).getTime()).toBe(now.getTime() - DAY_MS)
  })
})

describe('buildArchivePlan', () => {
  it('默认包含三张表及默认保留期', () => {
    const plan = buildArchivePlan({})
    expect(plan).toHaveLength(3)
    expect(plan.map((item) => item.table)).toEqual([
      'operationLogs',
      'usageEvents',
      'dashboardVersions',
    ])
    expect(plan[0]).toMatchObject({
      tableName: 'operation_logs',
      retentionDays: 180,
      batchSize: 1000,
    })
    expect(plan[1].retentionDays).toBe(365)
    expect(plan[2].retentionDays).toBe(365)
  })

  it('环境变量可覆盖保留天数与批大小', () => {
    const plan = buildArchivePlan({
      OPERATION_LOG_RETENTION_DAYS: '30',
      USAGE_EVENT_RETENTION_DAYS: '90',
      DASHBOARD_VERSION_RETENTION_DAYS: '120',
      ARCHIVE_BATCH_SIZE: '200',
    })
    expect(plan.map((item) => item.retentionDays)).toEqual([30, 90, 120])
    expect(plan.every((item) => item.batchSize === 200)).toBe(true)
  })

  it('ARCHIVE_ENABLED=false 时返回空计划', () => {
    expect(buildArchivePlan({ ARCHIVE_ENABLED: 'false' })).toEqual([])
    expect(buildArchivePlan({ ARCHIVE_ENABLED: '0' })).toEqual([])
    expect(buildArchivePlan({ ARCHIVE_ENABLED: 'off' })).toEqual([])
    expect(buildArchivePlan({ ARCHIVE_ENABLED: 'no' })).toEqual([])
  })
})

describe('isArchiveEnabled', () => {
  it('默认开启, 仅显式否定值关闭', () => {
    expect(isArchiveEnabled({})).toBe(true)
    expect(isArchiveEnabled({ ARCHIVE_ENABLED: 'true' })).toBe(true)
    expect(isArchiveEnabled({ ARCHIVE_ENABLED: 'FALSE' })).toBe(false)
  })
})

describe('getArchiveRunHour', () => {
  it('读取 ARCHIVE_RUN_HOUR', () => {
    expect(getArchiveRunHour({ ARCHIVE_RUN_HOUR: '5' })).toBe(5)
    expect(getArchiveRunHour({})).toBe(3)
  })
})

describe('formatDateKey', () => {
  it('输出 YYYY-MM-DD', () => {
    expect(formatDateKey(new Date(2026, 0, 5, 8, 0, 0))).toBe('2026-01-05')
  })
})

describe('shouldRunDaily', () => {
  const atHour = (hour: number, minute = 0) => new Date(2026, 9, 29, hour, minute, 0)

  it('未到执行整点时不执行', () => {
    expect(shouldRunDaily(atHour(2), 3, '')).toBe(false)
  })

  it('到达整点且当天未执行时执行', () => {
    expect(shouldRunDaily(atHour(3), 3, '')).toBe(true)
    expect(shouldRunDaily(atHour(15), 3, '2026-10-28')).toBe(true)
  })

  it('当天已执行过则跳过', () => {
    expect(shouldRunDaily(atHour(15), 3, '2026-10-29')).toBe(false)
  })
})
