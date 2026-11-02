/**
 * 简易 cron 匹配工具 (标准 5 段: 分 时 日 月 周)
 *
 * 不引入 node-cron/agenda 等第三方依赖。
 * 支持: * / 逗号 / 区间 / 步长 (如 *\/5, 1-5, 1,3,5)。
 */

/** 检查指定时间是否匹配 cron 表达式 */
export function matchCron(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const [min, hour, day, month, weekday] = parts
  const m = date.getMinutes()
  const h = date.getHours()
  const d = date.getDate()
  const mon = date.getMonth() + 1
  const w = date.getDay()

  function match(expr: string, val: number): boolean {
    if (expr === '*') return true
    // 处理逗号分隔
    for (const e of expr.split(',')) {
      // 处理步长 */n
      if (e.includes('/')) {
        const [base, step] = e.split('/')
        const stepNum = Number(step)
        if (base === '*' && stepNum > 0) {
          if (val % stepNum === 0) return true
        }
        continue
      }
      // 处理区间
      if (e.includes('-')) {
        const [lo, hi] = e.split('-').map(Number)
        if (val >= lo && val <= hi) return true
        continue
      }
      // 纯数字
      if (Number(e) === val) return true
    }
    return false
  }

  return match(min, m) && match(hour, h) && match(day, d) && match(month, mon) && match(weekday, w)
}

/** 各字段取值范围 (分 时 日 月 周) */
const CRON_RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
]

/** 校验标准 5 段 cron 表达式结构与取值是否合法 */
export function isValidCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false

  return parts.every((expr, index) => {
    const [lo, hi] = CRON_RANGES[index]
    const inRange = (n: number) => Number.isInteger(n) && n >= lo && n <= hi

    if (expr === '*') return true

    return expr.split(',').every((e) => {
      if (/^\*\/\d+$/.test(e)) return Number(e.split('/')[1]) > 0
      if (/^\d+-\d+$/.test(e)) {
        const [start, end] = e.split('-').map(Number)
        return inRange(start) && inRange(end) && start <= end
      }
      return /^\d+$/.test(e) && inRange(Number(e))
    })
  })
}

/** 判断两个时间是否处于同一分钟 (用于防止同一分钟内重复评估) */
export function isSameMinute(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate() &&
    a.getHours() === b.getHours() &&
    a.getMinutes() === b.getMinutes()
  )
}
