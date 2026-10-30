/**
 * ============================================================================
 * BI 低代码平台 - 只读 SQL 校验器 (防写入/提权绕过)
 * ============================================================================
 * 旧实现 (startsWith('SELECT') + 危险词正则) 的已知绕过面:
 *   - 多语句: SELECT 1; DROP TABLE x (mysql2 驱动虽默认禁多语句, 仍需应用层双保险)
 *   - WITH ... DELETE (MySQL 8 的 CTE 写入语法)
 *   - SELECT ... INTO OUTFILE / DUMPFILE (服务端写文件)
 *   - CALL 存储过程 / PREPARE 动态执行 / GET_LOCK / SLEEP 等
 *
 * 校验流程:
 *   1) 剥注释 (-- / # / [^_*]*), 字符串感知, 避免字符串内注释符破坏边界
 *   2) 剥字符串/反引号字面量为占位符 (关键字藏在字面量中不误伤也不放行)
 *   3) 禁多语句 (仅允许尾分号)
 *   4) 首词必须 SELECT; WITH 语句做 CTE 平衡扫描, 顶层主体必须 SELECT
 *   5) 危险关键字黑名单 + 危险短语黑名单 (INTO OUTFILE / FOR UPDATE / LOAD_FILE ...)
 *
 * 注: 这是应用层兜底, 生产的根治方案是给数据源配置只读数据库账号。
 * ============================================================================
 */

import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'

function reject(reason: string): never {
  throw new BizException(
    ErrorCode.DATASET_SQL_NOT_READONLY,
    `仅允许只读 SELECT 查询 (原因: ${reason})`,
  )
}

/**
 * 剥离注释: -- 行注释 / # 行注释 / 块注释
 * 字符串字面量感知: 跳过字符串内部内容, 避免其中的注释符破坏语句边界
 */
export function stripSqlComments(sql: string): string {
  let s = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    // 字符串/反引号字面量原样跳过 (内部内容不参与注释判定)
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      s += ch
      i++
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            s += quote + quote
            i += 2
            continue
          }
          break
        }
        s += sql[i]
        i++
      }
      if (i < n) {
        s += quote
        i++
      }
      continue
    }
    // 块注释
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      if (end < 0) reject('块注释未闭合')
      s += ' '
      i = end + 2
      continue
    }
    // -- 行注释
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i)
      i = end < 0 ? n : end
      continue
    }
    // # 行注释
    if (ch === '#') {
      const end = sql.indexOf('\n', i)
      i = end < 0 ? n : end
      continue
    }
    s += ch
    i++
  }
  return s
}

/**
 * 将字符串字面量与反引号标识符替换为占位符:
 * - 'xxx' / "xxx" -> '?'  (关键字藏在字符串中既不误伤黑名单也不可伪造语句)
 * - `xxx` -> `?`          (反引号保留字列名如 `update` 不误伤)
 */
export function stripSqlLiterals(sql: string): string {
  let s = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      let closed = false
      while (i < n) {
        if (sql[i] === '\\' && quote === "'") {
          i += 2 // MySQL 反斜杠转义
          continue
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2 // 双写转义
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) reject('字符串未闭合')
      s += "'?'"
      continue
    }
    if (ch === '`') {
      i++
      let closed = false
      while (i < n) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            i += 2
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) reject('标识符引用未闭合')
      s += '`?`'
      continue
    }
    s += ch
    i++
  }
  return s
}

/**
 * WITH CTE 处理: 平衡扫描跳过 `WITH name AS (...), name2 AS (...)` 前缀,
 * 返回顶层主体 (应为 SELECT ...)。顶层若为 UPDATE/DELETE 则返回原样,
 * 由后续首词检查/黑名单拦截。
 */
export function stripCtePrefix(sql: string): string {
  const s = sql.trim()
  const withMatch = s.match(/^WITH\b/i)
  if (!withMatch) return s

  let i = withMatch[0].length
  const n = s.length
  // CTE 头: [,] [RECURSIVE] name [(列列表)] AS
  // 注意: y (sticky) 模式下不能加 ^ 锚点, 否则 lastIndex>0 时永远匹配失败
  const nameRe =
    /\s*,?\s*(?:RECURSIVE\s+)?[`"]?[\w$]+[`"]?\s*(?:\((?:[^()]|\([^()]*\))*\))?\s*AS\s*/iy

  for (;;) {
    nameRe.lastIndex = i
    const nm = nameRe.exec(s)
    if (!nm) return s.slice(i) // 无法识别的 CTE 头, 交给后续检查
    i = nameRe.lastIndex // sticky 匹配的结束位置 (不能写成 nm[0].length)

    // 平衡扫描 AS 后的括号体
    while (i < n && /\s/.test(s[i])) i++
    if (s[i] !== '(') return s.slice(i)
    let depth = 0
    for (; i < n; i++) {
      if (s[i] === '(') depth++
      else if (s[i] === ')') {
        depth--
        if (depth === 0) {
          i++
          break
        }
      }
    }
    if (depth !== 0) reject('括号不匹配')

    // 检查括号体后的第一个非空白字符
    let k = i
    while (k < n && /\s/.test(s[k])) k++
    if (k >= n) reject('WITH 语句不完整')
    const rest = s.slice(k)
    if (rest.startsWith(',')) {
      i = k
      continue // 下一个 CTE
    }
    if (/^SELECT\b/i.test(rest)) return rest // CTE 区结束, 顶层 SELECT
    return rest // 顶层非 SELECT (UPDATE/DELETE 等), 交给后续拦截
  }
}

/**
 * 危险关键字黑名单 (词边界匹配):
 * 写入类 (INSERT/UPDATE/DELETE/REPLACE INTO...), DDL (DROP/ALTER/CREATE/RENAME...),
 * 权限 (GRANT/REVOKE), 执行类 (CALL/EXEC/EXECUTE/PREPARE/EXECUTE/HANDLER...),
 * 运维类 (KILL/SHUTDOWN/RESET/PURGE/OPTIMIZE/REPAIR/LOCK/UNLOCK/SET/LOAD)
 */
const DANGEROUS_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXEC|EXECUTE|CALL|HANDLER|PREPARE|DEALLOCATE|RENAME|LOCK|UNLOCK|KILL|SHUTDOWN|RESET|PURGE|OPTIMIZE|REPAIR|SET|LOAD)\b/i

/** 危险短语黑名单 (关键字黑名单覆盖不到的写法) */
const DANGEROUS_PHRASES: Array<[RegExp, string]> = [
  [/\bINTO\s+(?:OUTFILE|DUMPFILE|@)/i, 'SELECT ... INTO 写出'],
  [/\bFOR\s+(?:UPDATE|SHARE)\b/i, 'FOR UPDATE/SHARE 行锁'],
  [/\bGET_LOCK\s*\(/i, 'GET_LOCK 用户锁'],
  [/\bRELEASE_LOCK\s*\(/i, 'RELEASE_LOCK 用户锁'],
  [/\bLOAD_FILE\s*\(/i, 'LOAD_FILE 读服务端文件'],
  [/\bSLEEP\s*\(/i, 'SLEEP 拖延查询'],
  [/\bBENCHMARK\s*\(/i, 'BENCHMARK 压测函数'],
  [/\bREPLACE\s+INTO\b/i, 'REPLACE INTO 写入'],
  [/\bIS\s+NULL\s*INTO\b/i, '可疑 INTO 用法'],
]

/**
 * 只读 SQL 断言入口: 校验失败抛 BizException(DATASET_SQL_NOT_READONLY)
 */
export function assertReadOnlySql(rawSql: string): void {
  if (typeof rawSql !== 'string' || !rawSql.trim()) reject('空语句')

  // 1) 剥注释 (字符串感知)
  let s = stripSqlComments(rawSql)
  // 2) 剥字符串/反引号字面量
  s = stripSqlLiterals(s)
  // 3) 禁多语句 (仅允许尾分号)
  const body = s.trim().replace(/;+\s*$/, '')
  if (body.includes(';')) reject('不允许多语句')
  // 4) 危险关键字/短语: 对整条语句 (含 WITH CTE 体内) 检查
  //    字面量已剥离, 合法 SELECT 中不会出现这些裸关键字, 不会误伤
  const kw = body.match(DANGEROUS_KEYWORDS)
  if (kw) reject(`含受限关键字「${kw[0].toUpperCase()}」`)
  for (const [re, why] of DANGEROUS_PHRASES) {
    if (re.test(body)) reject(why)
  }
  // 5) CTE 前缀剥离 + 顶层必须 SELECT (拦截 WITH ... UPDATE/DELETE)
  const top = stripCtePrefix(body).trim()
  if (!/^SELECT\b/i.test(top)) reject('仅允许 SELECT 查询')
}
