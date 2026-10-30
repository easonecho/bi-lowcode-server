import { describe, it, expect, beforeEach } from 'vitest'
import {
  incCounter,
  getMetricsSnapshot,
  recordExportFailure,
  recordHttpRequest,
  recordLoginFailure,
  recordSchedulerFailure,
  renderMetrics,
  resetMetrics,
  metricUtils,
} from '../src/utils/metrics'

describe('metrics 采集与渲染', () => {
  beforeEach(() => {
    resetMetrics()
  })

  it('计数器按标签累加并以 Prometheus 文本格式输出', () => {
    incCounter('bi_http_requests_total', { method: 'GET', route: '/api/x', status: '200' })
    incCounter('bi_http_requests_total', { method: 'GET', route: '/api/x', status: '200' })

    const text = renderMetrics()
    expect(text).toContain('# TYPE bi_http_requests_total counter')
    expect(text).toContain('bi_http_requests_total{method="GET",route="/api/x",status="200"} 2')
  })

  it('请求直方图累计 bucket / sum / count', () => {
    recordHttpRequest('POST', '/api/datasets/:id/execute', 200, 250)

    const text = renderMetrics()
    const durationLine = text
      .split('\n')
      .find((line) => line.startsWith('bi_http_request_duration_seconds_sum'))
    expect(durationLine).toContain('0.25')
    expect(text).toContain('bi_http_request_duration_seconds_count{method="POST",route="/api/datasets/:id/execute"} 1')
    // 250ms 落在 0.5s 桶内
    expect(text).toContain(
      'bi_http_request_duration_seconds_bucket{method="POST",route="/api/datasets/:id/execute",le="0.25"} 1',
    )
    expect(text).toContain(
      'bi_http_request_duration_seconds_bucket{method="POST",route="/api/datasets/:id/execute",le="+Inf"} 1',
    )
  })

  it('业务失败指标按错误码 / 类型 / 任务名分组', () => {
    recordLoginFailure(50001)
    recordLoginFailure(50001)
    recordLoginFailure(50002)
    recordExportFailure('dataset', 'xlsx')
    recordSchedulerFailure('archive')

    const text = renderMetrics()
    expect(text).toContain('bi_login_failures_total{code="50001"} 2')
    expect(text).toContain('bi_login_failures_total{code="50002"} 1')
    expect(text).toContain('bi_export_failures_total{type="dataset",format="xlsx"} 1')
    expect(text).toContain('bi_scheduler_failures_total{job="archive"} 1')
  })

  it('输出进程与在线人数 Gauge', () => {
    const text = renderMetrics()
    expect(text).toContain('# TYPE bi_online_users gauge')
    expect(text).toMatch(/bi_online_users \d+/)
    expect(text).toContain('# TYPE bi_process_uptime_seconds gauge')
    expect(text).toContain('# TYPE bi_process_resident_memory_bytes gauge')
  })

  it('resetMetrics 清空所有计数', () => {
    recordLoginFailure(50001)
    resetMetrics()
    expect(renderMetrics()).not.toContain('bi_login_failures_total{')
  })
})

describe('getMetricsSnapshot', () => {
  beforeEach(() => {
    resetMetrics()
  })

  it('聚合请求量 / 5xx / 平均耗时与路由排行', () => {
    recordHttpRequest('GET', '/api/datasets', 200, 10)
    recordHttpRequest('GET', '/api/datasets', 500, 30)
    recordHttpRequest('POST', '/api/charts', 201, 60)

    const snap = getMetricsSnapshot()
    expect(snap.http.total).toBe(3)
    expect(snap.http.serverErrors).toBe(1)
    expect(snap.http.statuses.find((item) => item.status === '500')?.count).toBe(1)
    expect(snap.http.avgDurationMs).toBe(33.33)
    expect(snap.http.topRoutes[0]).toMatchObject({
      route: '/api/datasets',
      count: 2,
      avgDurationMs: 20,
    })
  })

  it('聚合登录/导出/调度失败指标', () => {
    recordLoginFailure(50001)
    recordLoginFailure(50001)
    recordExportFailure('chart', 'csv')
    recordSchedulerFailure('report')

    const snap = getMetricsSnapshot()
    expect(snap.loginFailures[0]).toEqual({ code: '50001', count: 2 })
    expect(snap.exportFailures[0]).toEqual({ type: 'chart', format: 'csv', count: 1 })
    expect(snap.schedulerFailures[0]).toEqual({ job: 'report', count: 1 })
  })

  it('空指标时返回零值而不抛错', () => {
    const snap = getMetricsSnapshot()
    expect(snap.http.total).toBe(0)
    expect(snap.http.avgDurationMs).toBe(0)
    expect(snap.http.topRoutes).toEqual([])
    expect(snap.loginFailures).toEqual([])
    expect(snap.memoryMb.rss).toBeGreaterThan(0)
  })
})

describe('metricUtils', () => {
  it('转义标签值中的反斜杠 / 引号 / 换行', () => {
    expect(metricUtils.escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd')
  })

  it('浮点数格式化最多保留 6 位小数', () => {
    expect(metricUtils.formatNumber(2)).toBe('2')
    expect(metricUtils.formatNumber(0.123456789)).toBe('0.123457')
  })
})
