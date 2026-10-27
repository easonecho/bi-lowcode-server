/**
 * 告警指标计算纯函数
 */

/** 对行数据做聚合计算; 数值字段无法解析时跳过 */
export function aggregateRows(
  rows: Record<string, unknown>[],
  field: string | null | undefined,
  aggregate: string,
): number {
  if (aggregate === 'count') return rows.length
  if (!field) return 0
  const numbers: number[] = []
  for (const row of rows) {
    const raw = row[field]
    // null/undefined/空串不参与聚合 (避免 Number(null) === 0 污染平均值)
    if (raw === null || raw === undefined || raw === '') continue
    const value = Number(raw)
    if (Number.isFinite(value)) numbers.push(value)
  }
  if (numbers.length === 0) return 0
  switch (aggregate) {
    case 'sum':
      return numbers.reduce((acc, n) => acc + n, 0)
    case 'avg':
      return numbers.reduce((acc, n) => acc + n, 0) / numbers.length
    case 'max':
      return numbers.reduce((acc, n) => (n > acc ? n : acc), numbers[0])
    case 'min':
      return numbers.reduce((acc, n) => (n < acc ? n : acc), numbers[0])
    default:
      return 0
  }
}

/** 阈值比较 */
export function compareValue(value: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case 'gt':
      return value > threshold
    case 'gte':
      return value >= threshold
    case 'lt':
      return value < threshold
    case 'lte':
      return value <= threshold
    case 'eq':
      return value === threshold
    case 'ne':
      return value !== threshold
    default:
      return false
  }
}
