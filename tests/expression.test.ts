import { describe, expect, it } from 'vitest'
import {
  compileExpression,
  evalExpression,
  createFieldEvaluator,
  FUNCTION_NAMES,
} from '../src/utils/expression'

function evalExpr(expr: string, row: Record<string, unknown> = {}) {
  const r = compileExpression(expr)
  expect(r.ok, r.error).toBe(true)
  return evalExpression(r.node!, row)
}

describe('表达式引擎 - 词法/语法', () => {
  it('算术运算', () => {
    expect(evalExpr('1 + 2 * 3')).toBe(7)
    expect(evalExpr('(1 + 2) * 3')).toBe(9)
    expect(evalExpr('10 / 4')).toBe(2.5)
    expect(evalExpr('10 % 3')).toBe(1)
    expect(evalExpr('2 ^ 10')).toBe(1024)
    expect(evalExpr('-5 + 3')).toBe(-2)
    expect(evalExpr('1e3 + 1')).toBe(1001)
  })

  it('除零返回 null', () => {
    expect(evalExpr('1 / 0')).toBeNull()
    expect(evalExpr('10 % 0')).toBeNull()
  })

  it('字符串字面量与转义', () => {
    expect(evalExpr("'a' + 1")).toBeNull() // 字符串做算术 → null
    expect(evalExpr("CONCAT('a', 1, true)")).toBe('a1true')
    expect(evalExpr("'it\\'s ok'")).toBe("it's ok")
    expect(evalExpr('"中文"')).toBe('中文')
  })

  it('比较与逻辑', () => {
    expect(evalExpr('1 < 2')).toBe(true)
    expect(evalExpr('2 >= 2')).toBe(true)
    expect(evalExpr('1 = 1')).toBe(true) // = 作为相等
    expect(evalExpr('1 != 2')).toBe(true)
    expect(evalExpr('1 > 2 && 3 > 2')).toBe(false)
    expect(evalExpr('1 > 2 || 3 > 2')).toBe(true)
    expect(evalExpr('1 > 2 and 3 > 2')).toBe(false)
    expect(evalExpr('1 > 2 OR 3 > 2')).toBe(true)
    expect(evalExpr('not 0')).toBe(true)
    expect(evalExpr('!1')).toBe(false)
  })

  it('三元与嵌套', () => {
    expect(evalExpr('1 > 0 ? "yes" : "no"')).toBe('yes')
    expect(evalExpr('0 > 1 ? "a" : (1 > 0 ? "b" : "c")')).toBe('b')
  })

  it('字段引用 (含中文) 与 {{}} 兼容', () => {
    const row = { price: 10, quantity: 3, 商品名: '苹果' }
    expect(evalExpr('price * quantity', row)).toBe(30)
    expect(evalExpr('{{price}} * {{quantity}}', row)).toBe(30) // 旧语法兼容
    expect(evalExpr('商品名', row)).toBe('苹果')
    expect(evalExpr('CONCAT(商品名, "x", price)', row)).toBe('苹果x10')
  })

  it('缺失字段按 null 处理', () => {
    expect(evalExpr('missing + 1')).toBeNull()
    expect(evalExpr('COALESCE(missing, 0)')).toBe(0)
  })

  it('语法错误返回中文提示', () => {
    expect(compileExpression('1 +').ok).toBe(false)
    expect(compileExpression('1 > 2 ? 3').ok).toBe(false)
    expect(compileExpression("'abc").ok).toBe(false)
    expect(compileExpression('1 2').ok).toBe(false)
    const r = compileExpression('price *')
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it('拒绝危险输入', () => {
    expect(compileExpression('process; exit').ok).toBe(false)
    expect(compileExpression('a.b').ok).toBe(false) // 不支持属性访问
    expect(compileExpression('__proto__').ok).toBe(true) // 但只作为字段名, 求值安全
    expect(evalExpr('__proto__ + 1')).toBeNull()
  })
})

describe('表达式引擎 - 内置函数', () => {
  it('数学函数', () => {
    expect(evalExpr('ABS(-3.5)')).toBe(3.5)
    expect(evalExpr('ROUND(3.14159, 2)')).toBe(3.14)
    expect(evalExpr('ROUND(2.5)')).toBe(3)
    expect(evalExpr('CEIL(1.2)')).toBe(2)
    expect(evalExpr('FLOOR(1.8)')).toBe(1)
    expect(evalExpr('SQRT(9)')).toBe(3)
    expect(evalExpr('POW(2, 8)')).toBe(256)
    expect(evalExpr('MIN(3, 1, 2)')).toBe(1)
    expect(evalExpr('MAX(3, 1, 2)')).toBe(3)
  })

  it('逻辑函数', () => {
    expect(evalExpr('IF(1 > 0, "是", "否")')).toBe('是')
    expect(evalExpr('IF(0, "是", "否")')).toBe('否')
    expect(evalExpr('COALESCE(null, null, 5)')).toBe(5)
    expect(evalExpr('NULLIF(3, 3)')).toBeNull()
    expect(evalExpr('NULLIF(3, 4)')).toBe(3)
  })

  it('字符串函数', () => {
    const row = { name: ' Hello World ' }
    expect(evalExpr('TRIM(name)', row)).toBe('Hello World')
    expect(evalExpr('UPPER("abc")')).toBe('ABC')
    expect(evalExpr('LOWER("ABC")')).toBe('abc')
    expect(evalExpr('LEN("中文abc")')).toBe(5)
    expect(evalExpr('LEFT("abcdef", 3)')).toBe('abc')
    expect(evalExpr('RIGHT("abcdef", 2)')).toBe('ef')
    expect(evalExpr('SUBSTRING("abcdef", 2, 3)')).toBe('bcd')
    expect(evalExpr('REPLACE("a-b-c", "-", "+")')).toBe('a+b+c')
    expect(evalExpr('CONTAINS("hello", "ell")')).toBe(true)
    expect(evalExpr('STARTSWITH("hello", "he")')).toBe(true)
    expect(evalExpr('ENDSWITH("hello", "lo")')).toBe(true)
  })

  it('日期函数', () => {
    const row = { d: '2026-10-26 08:30:00' }
    expect(evalExpr('YEAR(d)', row)).toBe(2026)
    expect(evalExpr('MONTH(d)', row)).toBe(10)
    expect(evalExpr('DAY(d)', row)).toBe(26)
    expect(evalExpr('DATEDIFF("2026-10-26", "2026-10-01")')).toBe(25)
    expect(evalExpr('YEAR(missing)')).toBeNull()
    expect(typeof evalExpr('NOW()')).toBe('string')
  })

  it('类型转换函数', () => {
    expect(evalExpr('NUMBER("3.14") + 1')).toBeCloseTo(4.14, 10)
    expect(evalExpr('NUMBER("abc")')).toBeNull()
    expect(evalExpr('STRING(123) + "!"')).toBeNull() // 字符串 + 字符串做算术? 见下
    expect(evalExpr('CONCAT(STRING(123), "!")')).toBe('123!')
    expect(evalExpr('DATE("2026-10-26 08:00:00")')).toBe('2026-10-26')
  })

  it('null 语义', () => {
    expect(evalExpr('null + 1')).toBeNull()
    expect(evalExpr('missing > 1')).toBe(false)
    expect(evalExpr('missing == null')).toBe(true)
    expect(evalExpr("CONCAT('a', null, 'b')")).toBe('ab')
  })

  it('未知函数编译期报错', () => {
    const r = compileExpression('FOO(1)')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未知函数')
  })

  it('函数清单非空且全大写', () => {
    expect(FUNCTION_NAMES.length).toBeGreaterThan(20)
    expect(FUNCTION_NAMES.every((n) => n === n.toUpperCase())).toBe(true)
  })
})

describe('createFieldEvaluator', () => {
  it('编译一次, 逐行求值', () => {
    const ev = createFieldEvaluator('{{price}} * {{quantity}}')
    expect(ev.eval({ price: 10, quantity: 2 })).toBe(20)
    expect(ev.eval({ price: 5, quantity: 3 })).toBe(15)
    expect(ev.eval({ price: 'x', quantity: 3 })).toBeNull() // 运行期错误 → null
  })

  it('编译失败抛出带信息的错误', () => {
    expect(() => createFieldEvaluator('price *')).toThrow()
  })
})
