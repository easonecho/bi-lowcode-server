/**
 * ============================================================================
 * BI 低代码平台 - 轻量级指标采集 (零依赖, Prometheus 文本格式)
 * ============================================================================
 * 设计取舍:
 *   - 不引入 prom-client, 手写最小指标注册表, 仅内存聚合 (进程重启清零)
 *   - 指标端点见 src/modules/metrics/metrics.routes.ts (GET /metrics)
 *   - 结构化快照见 getMetricsSnapshot(), 供系统监控页展示
 *
 * 指标清单:
 *   bi_http_requests_total{method,route,status}         HTTP 请求计数
 *   bi_http_request_duration_seconds{method,route}      请求耗时直方图
 *   bi_login_failures_total{code}                       登录失败次数
 *   bi_export_failures_total{type,format}               导出失败次数
 *   bi_scheduler_failures_total{job}                    调度任务失败次数
 *   bi_client_errors_total{source,level}                前端异常上报次数
 *   bi_online_users                                     在线用户数 (gauge)
 *   bi_process_resident_memory_bytes 等                  进程资源 (gauge)
 * ============================================================================
 */
import { getOnlineCount } from './online-tracker'

/** 直方图分桶 (秒) */
const HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

interface CounterDefinition {
  help: string
  labelNames: string[]
}

interface HistogramDefinition {
  help: string
  labelNames: string[]
}

const COUNTER_DEFS: Record<string, CounterDefinition> = {
  bi_http_requests_total: {
    help: 'HTTP 请求总数',
    labelNames: ['method', 'route', 'status'],
  },
  bi_login_failures_total: {
    help: '登录失败总数',
    labelNames: ['code'],
  },
  bi_export_failures_total: {
    help: '导出失败总数',
    labelNames: ['type', 'format'],
  },
  bi_scheduler_failures_total: {
    help: '定时调度失败总数',
    labelNames: ['job'],
  },
  bi_client_errors_total: {
    help: '前端异常上报总数',
    labelNames: ['source', 'level'],
  },
}

const HISTOGRAM_DEFS: Record<string, HistogramDefinition> = {
  bi_http_request_duration_seconds: {
    help: 'HTTP 请求耗时 (秒)',
    labelNames: ['method', 'route'],
  },
}

interface CounterEntry {
  labels: Record<string, string>
  value: number
}

interface HistogramEntry {
  labels: Record<string, string>
  bucketCounts: number[]
  sum: number
  count: number
}

/** key = 标签串; 保留结构化 labels 供快照聚合使用 */
const counterSeries = new Map<string, Map<string, CounterEntry>>()
const histogramSeries = new Map<string, Map<string, HistogramEntry>>()

/** 转义 Prometheus 标签值 (反斜杠 / 双引号 / 换行) */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** 生成 Prometheus 标签串 (name="value"), 同时作为内存序列的稳定 key */
function labelKey(name: string, labels: Record<string, string>): string {
  const def = COUNTER_DEFS[name] || HISTOGRAM_DEFS[name]
  const names = def ? def.labelNames : Object.keys(labels).sort()
  return names.map((n) => `${n}="${escapeLabelValue(labels[n] ?? '')}"`).join(',')
}

/** 数字格式化: 整数原样, 浮点最多 6 位小数 */
function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
}

/** 计数器自增 */
export function incCounter(name: string, labels: Record<string, string> = {}, value = 1): void {
  if (!COUNTER_DEFS[name]) return
  let series = counterSeries.get(name)
  if (!series) {
    series = new Map()
    counterSeries.set(name, series)
  }
  const key = labelKey(name, labels)
  const entry = series.get(key)
  if (entry) {
    entry.value += value
    return
  }
  series.set(key, { labels: { ...labels }, value })
}

/** 直方图观测 (value 为秒) */
export function observeHistogram(
  name: string,
  value: number,
  labels: Record<string, string> = {},
): void {
  if (!HISTOGRAM_DEFS[name] || !Number.isFinite(value)) return
  let series = histogramSeries.get(name)
  if (!series) {
    series = new Map()
    histogramSeries.set(name, series)
  }
  const key = labelKey(name, labels)
  let entry = series.get(key)
  if (!entry) {
    entry = {
      labels: { ...labels },
      bucketCounts: new Array(HISTOGRAM_BUCKETS.length).fill(0),
      sum: 0,
      count: 0,
    }
    series.set(key, entry)
  }
  for (let i = 0; i < HISTOGRAM_BUCKETS.length; i++) {
    if (value <= HISTOGRAM_BUCKETS[i]) entry.bucketCounts[i] += 1
  }
  entry.sum += value
  entry.count += 1
}

/** 记录一次 HTTP 请求 (durationMs 为毫秒, 内部转秒) */
export function recordHttpRequest(
  method: string,
  route: string,
  status: number,
  durationMs: number,
): void {
  incCounter('bi_http_requests_total', { method, route, status: String(status) })
  observeHistogram('bi_http_request_duration_seconds', durationMs / 1000, { method, route })
}

/** 记录登录失败 (code 为业务错误码, 保持标签基数可控) */
export function recordLoginFailure(code: number | string): void {
  incCounter('bi_login_failures_total', { code: String(code) })
}

/** 记录导出失败 */
export function recordExportFailure(type: string, format: string): void {
  incCounter('bi_export_failures_total', { type, format })
}

/** 记录调度任务失败: job = task | alert | report | archive */
export function recordSchedulerFailure(job: string): void {
  incCounter('bi_scheduler_failures_total', { job })
}

/** 渲染单个 counter 的样本行 */
function renderCounter(name: string): string[] {
  const def = COUNTER_DEFS[name]
  const series = counterSeries.get(name)
  const lines: string[] = [`# HELP ${name} ${def.help}`, `# TYPE ${name} counter`]
  if (!series || series.size === 0) return lines
  for (const [key, entry] of [...series.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sample = key ? `${name}{${key}}` : name
    lines.push(`${sample} ${formatNumber(entry.value)}`)
  }
  return lines
}

/** 渲染直方图样本行 (含 _bucket / _sum / _count) */
function renderHistogram(name: string): string[] {
  const def = HISTOGRAM_DEFS[name]
  const series = histogramSeries.get(name)
  const lines: string[] = [`# HELP ${name} ${def.help}`, `# TYPE ${name} histogram`]
  if (!series || series.size === 0) return lines
  for (const [key, entry] of [...series.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const prefix = key ? `${key},` : ''
    for (let i = 0; i < HISTOGRAM_BUCKETS.length; i++) {
      lines.push(`${name}_bucket{${prefix}le="${HISTOGRAM_BUCKETS[i]}"} ${entry.bucketCounts[i]}`)
    }
    lines.push(`${name}_bucket{${prefix}le="+Inf"} ${entry.count}`)
    lines.push(
      key
        ? `${name}_sum{${key}} ${formatNumber(entry.sum)}`
        : `${name}_sum ${formatNumber(entry.sum)}`,
    )
    lines.push(key ? `${name}_count{${key}} ${entry.count}` : `${name}_count ${entry.count}`)
  }
  return lines
}

/** 渲染进程与业务 Gauge 指标 */
function renderGauges(): string[] {
  const mem = process.memoryUsage()
  const lines: string[] = [
    '# HELP bi_process_resident_memory_bytes 进程常驻内存 (字节)',
    '# TYPE bi_process_resident_memory_bytes gauge',
    `bi_process_resident_memory_bytes ${mem.rss}`,
    '# HELP bi_nodejs_heap_size_used_bytes Node.js 已用堆内存 (字节)',
    '# TYPE bi_nodejs_heap_size_used_bytes gauge',
    `bi_nodejs_heap_size_used_bytes ${mem.heapUsed}`,
    '# HELP bi_nodejs_heap_size_total_bytes Node.js 堆内存总量 (字节)',
    '# TYPE bi_nodejs_heap_size_total_bytes gauge',
    `bi_nodejs_heap_size_total_bytes ${mem.heapTotal}`,
    '# HELP bi_process_uptime_seconds 进程运行时长 (秒)',
    '# TYPE bi_process_uptime_seconds gauge',
    `bi_process_uptime_seconds ${formatNumber(process.uptime())}`,
    '# HELP bi_online_users 当前在线用户数',
    '# TYPE bi_online_users gauge',
    `bi_online_users ${getOnlineCount()}`,
  ]
  return lines
}

/** 渲染全部指标 (Prometheus exposition format 0.0.4) */
export function renderMetrics(): string {
  const lines: string[] = []
  for (const name of Object.keys(COUNTER_DEFS).sort()) {
    lines.push(...renderCounter(name))
  }
  for (const name of Object.keys(HISTOGRAM_DEFS).sort()) {
    lines.push(...renderHistogram(name))
  }
  lines.push(...renderGauges())
  return `${lines.join('\n')}\n`
}

/** 清空内存指标 (单测用) */
export function resetMetrics(): void {
  counterSeries.clear()
  histogramSeries.clear()
}

/** 指标快照: 供前端系统监控页展示 (JSON, 非 Prometheus 格式) */
export interface MetricsSnapshot {
  http: {
    /** 请求总数 */
    total: number
    /** 5xx 服务端错误数 */
    serverErrors: number
    /** 平均耗时 (毫秒) */
    avgDurationMs: number
    /** 状态码分布 (按次数倒序) */
    statuses: Array<{ status: string; count: number }>
    /** 请求量最高的路由 (前 10) */
    topRoutes: Array<{ route: string; count: number; avgDurationMs: number }>
  }
  loginFailures: Array<{ code: string; count: number }>
  exportFailures: Array<{ type: string; format: string; count: number }>
  schedulerFailures: Array<{ job: string; count: number }>
  onlineUsers: number
  uptimeSeconds: number
  memoryMb: { rss: number; heapUsed: number; heapTotal: number }
}

/** 毫秒保留两位小数 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** 构造指标快照 */
export function getMetricsSnapshot(): MetricsSnapshot {
  const statusMap = new Map<string, number>()
  const routeMap = new Map<string, { count: number; totalMs: number }>()
  let total = 0
  let serverErrors = 0

  const requestSeries = counterSeries.get('bi_http_requests_total')
  if (requestSeries) {
    for (const entry of requestSeries.values()) {
      const status = entry.labels.status ?? 'unknown'
      total += entry.value
      if (Number(status) >= 500) serverErrors += entry.value
      statusMap.set(status, (statusMap.get(status) ?? 0) + entry.value)
    }
  }

  let durationCount = 0
  let durationSumSec = 0
  const durationSeries = histogramSeries.get('bi_http_request_duration_seconds')
  if (durationSeries) {
    for (const entry of durationSeries.values()) {
      durationCount += entry.count
      durationSumSec += entry.sum
      const route = entry.labels.route ?? 'unknown'
      const routeEntry = routeMap.get(route) ?? { count: 0, totalMs: 0 }
      routeEntry.count += entry.count
      routeEntry.totalMs += entry.sum * 1000
      routeMap.set(route, routeEntry)
    }
  }

  const statuses = [...statusMap.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count)

  const topRoutes = [...routeMap.entries()]
    .map(([route, item]) => ({
      route,
      count: item.count,
      avgDurationMs: item.count > 0 ? round2(item.totalMs / item.count) : 0,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)

  const loginFailures = [...(counterSeries.get('bi_login_failures_total')?.values() ?? [])]
    .map((entry) => ({ code: entry.labels.code ?? 'unknown', count: entry.value }))
    .sort((a, b) => b.count - a.count)

  const exportFailures = [...(counterSeries.get('bi_export_failures_total')?.values() ?? [])]
    .map((entry) => ({
      type: entry.labels.type ?? 'unknown',
      format: entry.labels.format ?? 'unknown',
      count: entry.value,
    }))
    .sort((a, b) => b.count - a.count)

  const schedulerFailures = [...(counterSeries.get('bi_scheduler_failures_total')?.values() ?? [])]
    .map((entry) => ({ job: entry.labels.job ?? 'unknown', count: entry.value }))
    .sort((a, b) => b.count - a.count)

  const mem = process.memoryUsage()
  return {
    http: {
      total,
      serverErrors,
      avgDurationMs: durationCount > 0 ? round2((durationSumSec * 1000) / durationCount) : 0,
      statuses,
      topRoutes,
    },
    loginFailures,
    exportFailures,
    schedulerFailures,
    onlineUsers: getOnlineCount(),
    uptimeSeconds: Math.round(process.uptime()),
    memoryMb: {
      rss: round2(mem.rss / 1024 / 1024),
      heapUsed: round2(mem.heapUsed / 1024 / 1024),
      heapTotal: round2(mem.heapTotal / 1024 / 1024),
    },
  }
}

/** 标签值转义/格式化工具 (单测可直接验证) */
export const metricUtils = { escapeLabelValue, labelKey, formatNumber }
