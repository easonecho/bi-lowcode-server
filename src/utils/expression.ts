/**
 * ============================================================================
 * 安全表达式引擎 (计算字段求值)
 * ============================================================================
 * 特性:
 *   - 手写词法 + 语法分析 (Pratt/递归下降), 不使用 eval / new Function, 无注入风险
 *   - 支持: 数字/字符串/布尔/null 字面量, 字段标识符 (含中文), {{field}} 兼容语法
 *   - 运算符: + - * / % ^(幂), 比较 = == != <> > >= < <=, 逻辑 and or not && || !
 *   - 三元: cond ? a : b
 *   - 函数: 数学/逻辑/字符串/日期/类型转换 (见 BUILTIN_FUNCTIONS)
 *   - null 语义: 算术传播 null, 比较遇 null 返回 false, CONCAT 跳过 null
 * ============================================================================
 */

// ----------------------------------------------------------------------------
// 类型
// ----------------------------------------------------------------------------

export type ExpressionValue = string | number | boolean | null | Date

/** AST 节点 */
export type ExprNode =
  | { kind: 'literal'; value: ExpressionValue }
  | { kind: 'ident'; name: string }
  | { kind: 'unary'; op: '-' | '!'; operand: ExprNode }
  | { kind: 'binary'; op: string; left: ExprNode; right: ExprNode }
  | { kind: 'ternary'; cond: ExprNode; then: ExprNode; other: ExprNode }
  | { kind: 'call'; name: string; args: ExprNode[] }

/** 编译结果: ok=false 时 error 为中文错误信息 */
export interface CompileResult {
  ok: boolean
  error?: string
  node?: ExprNode
  /** 表达式中引用的字段名 (用于校验字段是否存在) */
  identifiers?: string[]
}

// ----------------------------------------------------------------------------
// 词法分析
// ----------------------------------------------------------------------------

interface Token {
  type: 'num' | 'str' | 'ident' | 'op'
  value: string
  pos: number
}

const IDENT_START = /[A-Za-z_$\u4e00-\u9fa5_]/
const IDENT_PART = /[A-Za-z0-9_$\u4e00-\u9fa5]/

const MULTI_OPS = ['==', '!=', '<>', '>=', '<=', '&&', '||']
const SINGLE_OPS = ['+', '-', '*', '/', '%', '^', '>', '<', '=', '!', '(', ')', ',', '?', ':']
/** 逻辑单词运算符 (大小写不敏感) → 符号 (null 原型, 防止 __proto__ 等键命中原型链) */
const WORD_OPS: Record<string, string> = Object.assign(Object.create(null), {
  and: '&&',
  or: '||',
  not: '!',
  mod: '%',
})
const RESERVED = new Set(['true', 'false', 'null', 'and', 'or', 'not'])

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    // 数字
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const start = i
      while (i < input.length && /[0-9.]/.test(input[i])) i++
      // 支持科学计数法 1e5 / 1.2E-3
      if (/[eE]/.test(input[i] ?? '') && /[0-9+-]/.test(input[i + 1] ?? '')) {
        i++
        if (/[+-]/.test(input[i] ?? '')) i++
        while (i < input.length && /[0-9]/.test(input[i])) i++
      }
      tokens.push({ type: 'num', value: input.slice(start, i), pos: start })
      continue
    }
    // 字符串 (单/双引号, 支持反斜杠转义)
    if (ch === "'" || ch === '"') {
      const start = i
      i++
      let raw = ''
      while (i < input.length && input[i] !== ch) {
        if (input[i] === '\\' && i + 1 < input.length) {
          const next = input[i + 1]
          raw +=
            next === 'n'
              ? '\n'
              : next === 't'
                ? '\t'
                : next === 'r'
                  ? '\r'
                  : next === '\\'
                    ? '\\'
                    : next
          i += 2
        } else {
          raw += input[i]
          i++
        }
      }
      if (i >= input.length) throw new ExprError(`字符串缺少结束引号`, start)
      i++ // 跳过结束引号
      tokens.push({ type: 'str', value: raw, pos: start })
      continue
    }
    // 标识符 / 保留字 (含中文)
    if (IDENT_START.test(ch)) {
      const start = i
      while (i < input.length && IDENT_PART.test(input[i])) i++
      tokens.push({ type: 'ident', value: input.slice(start, i), pos: start })
      continue
    }
    // 运算符 / 括号
    const two = input.slice(i, i + 2)
    if (MULTI_OPS.includes(two)) {
      tokens.push({ type: 'op', value: two === '<>' ? '!=' : two, pos: i })
      i += 2
      continue
    }
    if (SINGLE_OPS.includes(ch)) {
      tokens.push({ type: 'op', value: ch === '<>' ? '!=' : ch, pos: i })
      i++
      continue
    }
    throw new ExprError(`无法识别的字符 "${ch}"`, i)
  }
  return tokens
}

export class ExprError extends Error {
  pos: number
  constructor(message: string, pos = 0) {
    super(message)
    this.pos = pos
  }
}

// ----------------------------------------------------------------------------
// 语法分析 (递归下降)
// ----------------------------------------------------------------------------

class Parser {
  private tokens: Token[]
  private idx = 0
  identifiers = new Set<string>()

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  private peek(): Token | undefined {
    return this.tokens[this.idx]
  }

  private next(): Token | undefined {
    return this.tokens[this.idx++]
  }

  private expectOp(op: string): void {
    const t = this.next()
    if (!t || t.type !== 'op' || t.value !== op) {
      throw new ExprError(`期望 "${op}"`, t?.pos ?? 0)
    }
  }

  private isOp(op: string): boolean {
    const t = this.peek()
    return !!t && t.type === 'op' && t.value === op
  }

  /** 单词逻辑运算符 (and / or / not), 大小写不敏感 */
  private isWordOp(op: string): boolean {
    const t = this.peek()
    return !!t && t.type === 'ident' && t.value.toLowerCase() === op
  }

  parse(): ExprNode {
    const node = this.parseTernary()
    const rest = this.peek()
    if (rest) {
      throw new ExprError(`表达式存在多余内容 "${rest.value}"`, rest.pos)
    }
    return node
  }

  private parseTernary(): ExprNode {
    const cond = this.parseOr()
    if (this.isOp('?')) {
      this.next()
      const then = this.parseTernary()
      this.expectOp(':')
      const other = this.parseTernary()
      return { kind: 'ternary', cond, then, other }
    }
    return cond
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd()
    while (this.isOp('||') || this.isWordOp('or')) {
      this.next()
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): ExprNode {
    let left = this.parseEquality()
    while (this.isOp('&&') || this.isWordOp('and')) {
      this.next()
      left = { kind: 'binary', op: '&&', left, right: this.parseEquality() }
    }
    return left
  }

  private parseEquality(): ExprNode {
    let left = this.parseComparison()
    while (this.isOp('==') || this.isOp('!=') || this.isOp('=')) {
      const raw = this.next()!.value
      const op = raw === '=' ? '==' : raw
      left = { kind: 'binary', op, left, right: this.parseComparison() }
    }
    return left
  }

  private parseComparison(): ExprNode {
    let left = this.parseAdditive()
    while (this.isOp('>') || this.isOp('>=') || this.isOp('<') || this.isOp('<=')) {
      const op = this.next()!.value
      left = { kind: 'binary', op, left, right: this.parseAdditive() }
    }
    return left
  }

  private parseAdditive(): ExprNode {
    let left = this.parseMultiplicative()
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.next()!.value
      left = { kind: 'binary', op, left, right: this.parseMultiplicative() }
    }
    return left
  }

  private parseMultiplicative(): ExprNode {
    let left = this.parseUnary()
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const op = this.next()!.value
      left = { kind: 'binary', op, left, right: this.parseUnary() }
    }
    return left
  }

  private parseUnary(): ExprNode {
    if (this.isOp('-')) {
      this.next()
      return { kind: 'unary', op: '-', operand: this.parseUnary() }
    }
    if (this.isOp('!') || this.isWordOp('not')) {
      this.next()
      return { kind: 'unary', op: '!', operand: this.parseUnary() }
    }
    return this.parsePower()
  }

  private parsePower(): ExprNode {
    const base = this.parsePrimary()
    if (this.isOp('^')) {
      this.next()
      return { kind: 'binary', op: '^', left: base, right: this.parseUnary() }
    }
    return base
  }

  private parsePrimary(): ExprNode {
    const t = this.next()
    if (!t) throw new ExprError('表达式意外结束')
    if (t.type === 'num') {
      const n = Number(t.value)
      if (!Number.isFinite(n)) throw new ExprError(`无效数字 "${t.value}"`, t.pos)
      return { kind: 'literal', value: n }
    }
    if (t.type === 'str') return { kind: 'literal', value: t.value }
    if (t.type === 'ident') {
      const lower = t.value.toLowerCase()
      if (lower === 'true') return { kind: 'literal', value: true }
      if (lower === 'false') return { kind: 'literal', value: false }
      if (lower === 'null' || lower === 'none') return { kind: 'literal', value: null }
      // 单词逻辑运算符: and / or / not
      if (WORD_OPS[lower]) {
        throw new ExprError(`"${t.value}" 不能用在这里`, t.pos)
      }
      // 函数调用
      if (this.isOp('(')) {
        if (!BUILTIN_FUNCTIONS[lower]) {
          throw new ExprError(`未知函数 "${t.value.toUpperCase()}"`, t.pos)
        }
        this.next()
        const args: ExprNode[] = []
        if (!this.isOp(')')) {
          args.push(this.parseTernary())
          while (this.isOp(',')) {
            this.next()
            args.push(this.parseTernary())
          }
        }
        this.expectOp(')')
        return { kind: 'call', name: lower, args }
      }
      // 普通字段
      if (RESERVED.has(lower)) throw new ExprError(`"${t.value}" 不能用在这里`, t.pos)
      this.identifiers.add(t.value)
      return { kind: 'ident', name: t.value }
    }
    if (t.value === '(') {
      const node = this.parseTernary()
      this.expectOp(')')
      return node
    }
    throw new ExprError(`此处不能使用 "${t.value}"`, t.pos)
  }
}

// ----------------------------------------------------------------------------
// 内置函数
// ----------------------------------------------------------------------------

type Fn = (args: ExpressionValue[]) => ExpressionValue

function toNumber(v: ExpressionValue): number | null {
  if (v === null) return null
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof Date) return v.getTime()
  const n = Number(String(v).trim())
  return Number.isFinite(n) ? n : null
}

function toStr(v: ExpressionValue): string {
  if (v === null) return ''
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

/** 宽松转 Date: Date | 时间戳 | ISO/常见日期字符串, 失败返回 null */
function toDate(v: ExpressionValue): Date | null {
  if (v === null) return null
  if (v instanceof Date) return v
  if (typeof v === 'number') {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const s = String(v).trim()
  if (/^\d{4}-\d{1,2}-\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?)?/.test(s)) {
    const d = new Date(s.replace(' ', 'T'))
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

const BUILTIN_FUNCTION_DEFS: Record<string, Fn> = {
  // ---- 数学 ----
  abs: (a) => {
    const n = toNumber(a[0])
    return n === null ? null : Math.abs(n)
  },
  round: (a) => {
    const n = toNumber(a[0])
    if (n === null) return null
    const d = Math.trunc(toNumber(a[1]) ?? 0)
    const p = Math.pow(10, d)
    return Math.round((n + Number.EPSILON * Math.sign(n)) * p) / p
  },
  ceil: (a) => {
    const n = toNumber(a[0])
    return n === null ? null : Math.ceil(n)
  },
  floor: (a) => {
    const n = toNumber(a[0])
    return n === null ? null : Math.floor(n)
  },
  sqrt: (a) => {
    const n = toNumber(a[0])
    return n === null ? null : Math.sqrt(n)
  },
  pow: (a) => {
    const x = toNumber(a[0])
    const y = toNumber(a[1])
    return x === null || y === null ? null : Math.pow(x, y)
  },
  min: (a) => {
    const nums = a.map(toNumber).filter((n): n is number => n !== null)
    return nums.length ? Math.min(...nums) : null
  },
  max: (a) => {
    const nums = a.map(toNumber).filter((n): n is number => n !== null)
    return nums.length ? Math.max(...nums) : null
  },

  // ---- 逻辑 ----
  if: (a) => (a[0] ? (a[1] ?? null) : (a[2] ?? null)),
  coalesce: (a) => a.find((v) => v !== null && v !== undefined) ?? null,
  nullif: (a) => (a[0] === a[1] ? null : (a[0] ?? null)),

  // ---- 字符串 ----
  concat: (a) =>
    a
      .filter((v) => v !== null && v !== undefined)
      .map(toStr)
      .join(''),
  upper: (a) => (a[0] === null ? null : toStr(a[0]).toUpperCase()),
  lower: (a) => (a[0] === null ? null : toStr(a[0]).toLowerCase()),
  trim: (a) => (a[0] === null ? null : toStr(a[0]).trim()),
  len: (a) => (a[0] === null ? null : toStr(a[0]).length),
  left: (a) => {
    if (a[0] === null) return null
    const n = Math.trunc(toNumber(a[1]) ?? 0)
    return n <= 0 ? '' : toStr(a[0]).slice(0, n)
  },
  right: (a) => {
    if (a[0] === null) return null
    const n = Math.trunc(toNumber(a[1]) ?? 0)
    const s = toStr(a[0])
    return n <= 0 ? '' : n >= s.length ? s : s.slice(-n)
  },
  substring: (a) => {
    if (a[0] === null) return null
    const s = toStr(a[0])
    const start = Math.max(0, Math.trunc(toNumber(a[1]) ?? 1) - 1)
    const len = a[2] === undefined ? s.length : Math.trunc(toNumber(a[2]) ?? 0)
    return len <= 0 ? '' : s.slice(start, start + len)
  },
  replace: (a) =>
    a[0] === null
      ? null
      : toStr(a[0])
          .split(toStr(a[1]))
          .join(toStr(a[2] ?? '')),
  contains: (a) => (a[0] === null || a[1] === null ? false : toStr(a[0]).includes(toStr(a[1]))),
  startswith: (a) => (a[0] === null || a[1] === null ? false : toStr(a[0]).startsWith(toStr(a[1]))),
  endswith: (a) => (a[0] === null || a[1] === null ? false : toStr(a[0]).endsWith(toStr(a[1]))),

  // ---- 日期 ----
  year: (a) => {
    const d = toDate(a[0])
    return d ? d.getFullYear() : null
  },
  month: (a) => {
    const d = toDate(a[0])
    return d ? d.getMonth() + 1 : null
  },
  day: (a) => {
    const d = toDate(a[0])
    return d ? d.getDate() : null
  },
  datediff: (a) => {
    const d1 = toDate(a[0])
    const d2 = toDate(a[1])
    if (!d1 || !d2) return null
    return Math.floor((d1.getTime() - d2.getTime()) / 86400000)
  },
  now: () => new Date().toISOString(),

  // ---- 类型转换 ----
  number: (a) => toNumber(a[0]),
  string: (a) => (a[0] === null ? null : toStr(a[0])),
  date: (a) => {
    const d = toDate(a[0])
    return d ? d.toISOString().slice(0, 10) : null
  },
}

/** null 原型 (防止 `__proto__` 等字段名命中原型链) */
const BUILTIN_FUNCTIONS: Record<string, Fn> = Object.assign(
  Object.create(null),
  BUILTIN_FUNCTION_DEFS,
)

/** 函数名清单 (供前端提示与后端校验) */
export const FUNCTION_NAMES = Object.keys(BUILTIN_FUNCTIONS).map((k) => k.toUpperCase())

// ----------------------------------------------------------------------------
// 求值
// ----------------------------------------------------------------------------

function evalNode(node: ExprNode, row: Record<string, unknown>): ExpressionValue {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'ident': {
      const v = row[node.name]
      if (v === undefined) return null
      if (v instanceof Date) return v
      if (typeof v === 'object' && v !== null) return toStr(v as never)
      return v as ExpressionValue
    }
    case 'unary': {
      const v = evalNode(node.operand, row)
      if (node.op === '-') {
        const n = toNumber(v)
        return n === null ? null : -n
      }
      return !v
    }
    case 'binary':
      return evalBinary(node.op, node.left, node.right, row)
    case 'ternary':
      return evalNode(node.cond, row) ? evalNode(node.then, row) : evalNode(node.other, row)
    case 'call': {
      const fn = BUILTIN_FUNCTIONS[node.name]
      if (!fn) throw new ExprError(`未知函数 "${node.name.toUpperCase()}"`)
      return fn(node.args.map((arg) => evalNode(arg, row)))
    }
  }
}

function evalBinary(
  op: string,
  l: ExprNode,
  r: ExprNode,
  row: Record<string, unknown>,
): ExpressionValue {
  // && / || 短路
  if (op === '&&') {
    return evalNode(l, row) && evalNode(r, row)
  }
  if (op === '||') {
    return evalNode(l, row) || evalNode(r, row)
  }
  const a = evalNode(l, row)
  const b = evalNode(r, row)
  switch (op) {
    case '==':
      return a === null || b === null ? a === b : looseEquals(a, b)
    case '!=':
      return a === null || b === null ? a !== b : !looseEquals(a, b)
    case '>':
    case '>=':
    case '<':
    case '<=': {
      if (a === null || b === null) return false
      if (typeof a === 'string' && typeof b === 'string') {
        return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b
      }
      const x = toNumber(a)
      const y = toNumber(b)
      if (x === null || y === null) return false
      return op === '>' ? x > y : op === '>=' ? x >= y : op === '<' ? x < y : x <= y
    }
  }
  // 算术: null 传播
  if (a === null || b === null) return null
  const x = toNumber(a)
  const y = toNumber(b)
  if (x === null || y === null) return null
  switch (op) {
    case '+':
      return x + y
    case '-':
      return x - y
    case '*':
      return x * y
    case '/':
      return y === 0 ? null : x / y
    case '%':
      return y === 0 ? null : x % y
    case '^':
      return Math.pow(x, y)
  }
  throw new ExprError(`不支持的运算符 "${op}"`)
}

function looseEquals(a: ExpressionValue, b: ExpressionValue): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    return toNumber(a) === toNumber(b)
  }
  if (typeof a === 'number' || typeof b === 'number') {
    const x = toNumber(a)
    const y = toNumber(b)
    return x !== null && y !== null && x === y
  }
  return toStr(a) === toStr(b)
}

// ----------------------------------------------------------------------------
// 对外 API
// ----------------------------------------------------------------------------

/** {{field}} 预处理 → 字段标识符 (兼容旧语法, 字段名含中文/特殊字符也可用) */
function normalizeExpression(expr: string): string {
  return expr.replace(/\{\{([^}]+)\}\}/g, (_m, name: string) => {
    const key = name.trim()
    if (!IDENT_START.test(key[0] ?? '') || [...key].some((c) => !IDENT_PART.test(c))) {
      throw new ExprError(`{{${name}}} 不是有效的字段名`)
    }
    return key
  })
}

/**
 * 编译表达式 → AST。
 * 失败时返回 { ok: false, error: 中文错误信息 }。
 */
export function compileExpression(rawExpr: string): CompileResult {
  if (!rawExpr || !rawExpr.trim()) {
    return { ok: false, error: '表达式不能为空' }
  }
  try {
    const expr = normalizeExpression(rawExpr)
    const parser = new Parser(tokenize(expr))
    const node = parser.parse()
    return { ok: true, node, identifiers: [...parser.identifiers] }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '表达式无效' }
  }
}

/**
 * 求值已编译的表达式。
 * 运行期错误 (如字符串做算术) 返回 null, 由调用方决定如何呈现。
 */
export function evalExpression(node: ExprNode, row: Record<string, unknown>): ExpressionValue {
  try {
    return evalNode(node, row)
  } catch {
    return null
  }
}

/** 编译 + 逐行求值的便捷封装 */
export function createFieldEvaluator(rawExpr: string): {
  eval: (row: Record<string, unknown>) => ExpressionValue
} {
  const compiled = compileExpression(rawExpr)
  if (!compiled.ok || !compiled.node) {
    throw new ExprError(compiled.error || '表达式无效')
  }
  return { eval: (row) => evalExpression(compiled.node!, row) }
}
