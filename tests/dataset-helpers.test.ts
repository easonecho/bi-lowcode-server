/**
 * 数据集纯函数工具单测
 * 覆盖拆分自 dataset.service.ts 的参数化 SQL、字段配置、类型转换与表达式校验。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyFieldConfig,
  applyLimitToSql,
  applyParamsToSql,
  buildPageSql,
  configErrorMsg,
  convertType,
  normalizeFieldDefs,
  sanitizeLimit,
  validateCalcExpression,
  validateComputedExpressions,
  validateParams,
} from '../src/modules/dataset/dataset-helpers'

describe('applyParamsToSql', () => {
  it('按占位符顺序输出 ? 并合并参数默认值', () => {
    const defs = [
      { name: 'region', type: 'string' as const, defaultValue: '华东' },
      { name: 'minAmount', type: 'number' as const, defaultValue: 100 },
    ]
    const result = applyParamsToSql(
      'SELECT * FROM t WHERE region = {{region}} AND amount >= {{minAmount}} AND x = {{missing}}',
      {},
      defs,
    )

    expect(result.sql).toBe('SELECT * FROM t WHERE region = ? AND amount >= ? AND x = ?')
    expect(result.values).toEqual(['华东', 100, null])
  })

  it('实际参数覆盖默认值, 布尔转换为 0/1', () => {
    const result = applyParamsToSql('SELECT {{a}}, {{b}}', { a: false, b: true })
    expect(result.sql).toBe('SELECT ?, ?')
    expect(result.values).toEqual([0, 1])
  })

  it('无占位符时 SQL 原样返回且 values 为空', () => {
    const result = applyParamsToSql('SELECT 1', { unused: 1 })
    expect(result.sql).toBe('SELECT 1')
    expect(result.values).toEqual([])
  })
})

describe('validateParams', () => {
  const defs = [
    { name: 'region', type: 'string' as const, required: true },
    { name: 'page', type: 'number' as const, required: false },
  ]

  it('必填参数缺失/为空时抛中文错误', () => {
    expect(() => validateParams({}, defs)).toThrow('参数 region 是必填项')
    expect(() => validateParams({ region: null }, defs)).toThrow('参数 region 是必填项')
    expect(() => validateParams({ region: '' }, defs)).toThrow('参数 region 是必填项')
  })

  it('传入 0 视为有效值', () => {
    expect(() => validateParams({ region: 0 }, defs)).not.toThrow()
  })

  it('无参数定义时不校验', () => {
    expect(() => validateParams({}, [])).not.toThrow()
    expect(() => validateParams({}, undefined)).not.toThrow()
  })
})

describe('applyFieldConfig', () => {
  it('应用别名、类型转换与计算字段, 并保留未配置字段', () => {
    const rows = [{ region: '华东', cost: 100, extra: 'keep' }]
    const defs = [
      { name: 'region', alias: '区域', type: 'string' as const },
      { name: 'cost', alias: '成本', type: 'number' as const },
      { name: 'profit', alias: '利润', computed: true, expression: 'cost * 0.2' },
    ]

    const result = applyFieldConfig(rows, defs)

    expect(result.columns).toEqual(['区域', '成本', '利润', 'extra'])
    expect(result.rows[0]).toEqual({ 区域: '华东', 成本: 100, 利润: 20, extra: 'keep' })
  })

  it('visible=false 的字段不输出, 且不进入未配置字段兜底', () => {
    const rows = [{ a: 1, secret: 's', b: 2 }]
    const defs = [
      { name: 'a', visible: true },
      { name: 'secret', visible: false },
    ]

    const result = applyFieldConfig(rows, defs)

    expect(result.columns).toEqual(['a', 'b'])
    expect(result.rows[0]).not.toHaveProperty('secret')
  })

  it('无字段配置时以首行列名作为 columns', () => {
    const rows = [{ a: 1, b: 2 }]
    expect(applyFieldConfig(rows, [])).toEqual({ rows, columns: ['a', 'b'] })
  })

  it('空结果集且无字段配置时 columns 为空', () => {
    expect(applyFieldConfig([], [])).toEqual({ rows: [], columns: [] })
  })

  it('计算字段表达式非法时 fail-fast 并带字段名', () => {
    const defs = [{ name: 'bad', alias: '坏字段', computed: true, expression: '1 +' }]
    expect(() => applyFieldConfig([{ bad: 1 }], defs)).toThrow('计算字段 "坏字段" 表达式无效')
  })
})

describe('convertType', () => {
  it('空值与未指定类型原样返回', () => {
    expect(convertType(null, 'number')).toBeNull()
    expect(convertType(undefined, 'string')).toBeUndefined()
    expect(convertType('42')).toBe('42')
  })

  it('数值转换: 非法值返回 null', () => {
    expect(convertType('3.5', 'number')).toBe(3.5)
    expect(convertType('abc', 'number')).toBeNull()
    expect(convertType(true, 'number')).toBe(1)
  })

  it('字符串/布尔/日期转换', () => {
    expect(convertType(42, 'string')).toBe('42')
    expect(convertType(0, 'boolean')).toBe(false)
    expect(convertType(1, 'boolean')).toBe(true)
    expect(convertType(new Date('2024-01-02T03:04:05.000Z'), 'date')).toBe('2024-01-02')
    expect(convertType(new Date('2024-01-02T03:04:05.000Z'), 'datetime')).toBe(
      '2024-01-02T03:04:05.000Z',
    )
  })
})

describe('validateComputedExpressions', () => {
  it('合法计算字段通过', () => {
    expect(() =>
      validateComputedExpressions([{ name: 'profit', computed: true, expression: 'a - b' }]),
    ).not.toThrow()
  })

  it('非法表达式抛错并带别名/名称', () => {
    expect(() =>
      validateComputedExpressions([
        { name: 'profit', alias: '利润', computed: true, expression: '1 +' },
      ]),
    ).toThrow('计算字段 "利润" 表达式无效')
  })

  it('非计算字段/空定义不校验', () => {
    expect(() => validateComputedExpressions(undefined)).not.toThrow()
    expect(() =>
      validateComputedExpressions([{ name: 'a', expression: '1 +' }]),
    ).not.toThrow()
  })
})

describe('normalizeFieldDefs', () => {
  it('数组直接返回', () => {
    const defs = [{ name: 'a' }]
    expect(normalizeFieldDefs(defs)).toBe(defs)
  })

  it('JSON 字符串解析为数组', () => {
    expect(normalizeFieldDefs('[{"name":"a"}]')).toEqual([{ name: 'a' }])
  })

  it('空串/非法 JSON/非数组返回 undefined', () => {
    expect(normalizeFieldDefs('')).toBeUndefined()
    expect(normalizeFieldDefs('not-json')).toBeUndefined()
    expect(normalizeFieldDefs('{"name":"a"}')).toBeUndefined()
    expect(normalizeFieldDefs(null)).toBeUndefined()
  })
})

describe('sanitizeLimit', () => {
  it('空/非正数/非法值返回 null', () => {
    expect(sanitizeLimit(undefined)).toBeNull()
    expect(sanitizeLimit(null)).toBeNull()
    expect(sanitizeLimit(0)).toBeNull()
    expect(sanitizeLimit(-1)).toBeNull()
    expect(sanitizeLimit('abc')).toBeNull()
  })

  it('数值取整并夹在 10000 以内', () => {
    expect(sanitizeLimit(5.9)).toBe(5)
    expect(sanitizeLimit('10')).toBe(10)
    expect(sanitizeLimit(10001)).toBe(10000)
    expect(sanitizeLimit(10000)).toBe(10000)
  })
})

describe('applyLimitToSql', () => {
  it('无 LIMIT 时直接追加', () => {
    expect(applyLimitToSql('SELECT * FROM t', 5000)).toBe('SELECT * FROM t LIMIT 5000')
    expect(applyLimitToSql('SELECT * FROM t;  ', 10)).toBe('SELECT * FROM t LIMIT 10')
  })

  it('已有 LIMIT 时包一层子查询, 避免双 LIMIT', () => {
    expect(applyLimitToSql('SELECT * FROM t LIMIT 10', 5000)).toBe(
      'SELECT * FROM (SELECT * FROM t LIMIT 10) AS bi_limit_src LIMIT 5000',
    )
    expect(applyLimitToSql('SELECT * FROM t LIMIT ? OFFSET ?', 20)).toBe(
      'SELECT * FROM (SELECT * FROM t LIMIT ? OFFSET ?) AS bi_limit_src LIMIT 20',
    )
    expect(applyLimitToSql('SELECT * FROM t LIMIT 5, 10', 100)).toBe(
      'SELECT * FROM (SELECT * FROM t LIMIT 5, 10) AS bi_limit_src LIMIT 100',
    )
  })

  it('不误判子查询中的 LIMIT', () => {
    expect(
      applyLimitToSql('SELECT * FROM (SELECT * FROM t LIMIT 10) sub WHERE sub.a > 1', 5000),
    ).toBe('SELECT * FROM (SELECT * FROM t LIMIT 10) sub WHERE sub.a > 1 LIMIT 5000')
  })
})

describe('configErrorMsg', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('开发环境返回原始错误信息', () => {
    vi.stubEnv('NODE_ENV', 'development')
    expect(configErrorMsg(new Error('连接超时'))).toBe('连接超时')
  })

  it('非开发环境隐藏错误细节', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(configErrorMsg(new Error('连接超时'))).toBeUndefined()
  })
})

describe('validateCalcExpression', () => {
  it('合法表达式返回 identifiers', () => {
    const result = validateCalcExpression('price * quantity')
    expect(result.valid).toBe(true)
    expect(result.identifiers).toEqual(expect.arrayContaining(['price', 'quantity']))
  })

  it('提供字段白名单时识别未知字段', () => {
    const result = validateCalcExpression('price * tax', ['price'])
    expect(result.valid).toBe(false)
    expect(result.unknownFields).toEqual(['tax'])
    expect(result.error).toContain('未知字段')
  })

  it('语法错误返回 valid=false 与错误信息', () => {
    const result = validateCalcExpression('1 +')
    expect(result.valid).toBe(false)
    expect(typeof result.error).toBe('string')
  })
})

describe('buildPageSql', () => {
  it('无排序且原 SQL 无 LIMIT 时直接追加 OFFSET, 保留原 ORDER BY', () => {
    const sql = buildPageSql('SELECT * FROM t ORDER BY created_at DESC', 20, 40)
    expect(sql).toBe('SELECT * FROM t ORDER BY created_at DESC LIMIT 20 OFFSET 40')
  })

  it('指定排序时包一层子查询, 避免与原 ORDER BY 冲突', () => {
    const sql = buildPageSql('SELECT * FROM t ORDER BY created_at DESC', 20, 40, '`amount` DESC')
    expect(sql).toBe(
      'SELECT * FROM (SELECT * FROM t ORDER BY created_at DESC) AS bi_page_src ORDER BY `amount` DESC LIMIT 20 OFFSET 40',
    )
  })

  it('原 SQL 自带 LIMIT 时包一层子查询, 保证 OFFSET 合法', () => {
    const sql = buildPageSql('SELECT * FROM t LIMIT 100', 20, 40)
    expect(sql).toBe('SELECT * FROM (SELECT * FROM t LIMIT 100) AS bi_page_src LIMIT 20 OFFSET 40')
  })

  it('对 limit/offset 做下界保护并清理结尾分号', () => {
    const sql = buildPageSql('SELECT * FROM t;', 0, -5)
    expect(sql).toBe('SELECT * FROM t LIMIT 1 OFFSET 0')
  })
})
