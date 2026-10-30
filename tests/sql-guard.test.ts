import { describe, it, expect } from 'vitest'
import {
  assertReadOnlySql,
  stripSqlComments,
  stripSqlLiterals,
  stripCtePrefix,
} from '../src/utils/sql-guard'

const ok = (sql: string) => expect(() => assertReadOnlySql(sql)).not.toThrow()
const bad = (sql: string) => expect(() => assertReadOnlySql(sql)).toThrow()

describe('stripSqlComments', () => {
  it('剥离 -- 与 # 行注释及块注释', () => {
    expect(stripSqlComments('SELECT 1 -- c\nSELECT 2')).toBe('SELECT 1 \nSELECT 2')
    expect(stripSqlComments('SELECT 1 # c\nSELECT 2')).toBe('SELECT 1 \nSELECT 2')
    expect(stripSqlComments('SELECT /* x */ 1')).toBe('SELECT   1')
  })

  it('字符串内部的注释符不被剥离', () => {
    expect(stripSqlComments("SELECT 'a--b', 'c#d', 'e/*f'")).toBe("SELECT 'a--b', 'c#d', 'e/*f'")
  })

  it('未闭合块注释抛错', () => {
    expect(() => stripSqlComments('SELECT /* 1')).toThrow()
  })
})

describe('stripSqlLiterals', () => {
  it('字符串替换为占位符', () => {
    expect(stripSqlLiterals("SELECT 'x', \"y\"")).toBe("SELECT '?', '?'")
  })
  it('反引号标识符替换为占位符', () => {
    expect(stripSqlLiterals('SELECT `update` FROM t')).toBe('SELECT `?` FROM t')
  })
  it('支持引号转义与反斜杠转义', () => {
    expect(stripSqlLiterals("SELECT 'a''b', 'c\\'d'")).toBe("SELECT '?', '?'")
  })
  it('未闭合字符串抛错', () => {
    expect(() => stripSqlLiterals("SELECT 'abc")).toThrow()
  })
})

describe('stripCtePrefix', () => {
  it('非 WITH 语句原样返回', () => {
    expect(stripCtePrefix('SELECT 1')).toBe('SELECT 1')
  })
  it('跳过单/多 CTE 与 RECURSIVE', () => {
    expect(stripCtePrefix('WITH t AS (SELECT 1) SELECT * FROM t')).toBe('SELECT * FROM t')
    expect(stripCtePrefix('WITH a AS (SELECT 1), b AS (SELECT 2) SELECT * FROM a,b')).toBe(
      'SELECT * FROM a,b',
    )
    expect(
      stripCtePrefix('WITH RECURSIVE c AS (SELECT 1) SELECT * FROM c'),
    ).toBe('SELECT * FROM c')
  })
  it('WITH 后顶层 UPDATE 原样返回供黑名单拦截', () => {
    expect(stripCtePrefix('WITH t AS (SELECT 1) UPDATE t SET a = 1')).toBe(
      'UPDATE t SET a = 1',
    )
  })
})

describe('assertReadOnlySql 放行', () => {
  it('普通 SELECT', () => {
    ok('SELECT id, name FROM users WHERE id = 1')
  })
  it('带尾分号', () => {
    ok('SELECT 1;')
  })
  it('多行 + 注释', () => {
    ok('SELECT 1 -- 注释\nFROM t /* 块注释 */')
  })
  it('WITH CTE SELECT', () => {
    ok('WITH t AS (SELECT 1) SELECT * FROM t')
  })
  it('RECURSIVE CTE', () => {
    ok('WITH RECURSIVE c AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT * FROM c')
  })
  it('注释中藏写语句不误伤也不生效', () => {
    ok('SELECT 1 -- DROP TABLE x\n/* DELETE FROM t */')
  })
  it('字符串中藏写语句不误伤', () => {
    ok("SELECT 'DROP TABLE x' AS msg")
  })
  it('REPLACE 函数不误伤', () => {
    ok("SELECT REPLACE(name, 'a', 'b') FROM t")
  })
  it('反引号保留字列名不误伤', () => {
    ok('SELECT `update`, `delete`, `load` FROM t')
  })
  it('分页子查询', () => {
    ok('SELECT * FROM (SELECT id FROM t ORDER BY id LIMIT 10 OFFSET 20) AS p')
  })
})

describe('assertReadOnlySql 拒绝', () => {
  it('空语句', () => {
    bad('   ')
  })
  it('非 SELECT 开头', () => {
    bad('SHOW TABLES')
    bad('EXPLAIN SELECT 1')
    bad('DESC t')
  })
  it('多语句', () => {
    bad('SELECT 1; DROP TABLE x')
    bad('SELECT 1 ;SELECT 2')
  })
  it('字符串未闭合 (多语句注入的经典收口)', () => {
    bad("SELECT 'a; DROP TABLE x")
  })
  it('裸写语句', () => {
    bad('INSERT INTO t VALUES (1)')
    bad("UPDATE t SET a = 1 WHERE id = 1")
    bad('DELETE FROM t')
    bad('DROP TABLE t')
    bad('TRUNCATE TABLE t')
    bad('ALTER TABLE t ADD c INT')
    bad('CREATE TABLE t (id INT)')
    bad('GRANT ALL ON *.* TO u')
    bad('CALL do_something()')
    bad('SET @a = 1')
  })
  it('WITH 后接 DELETE/UPDATE (MySQL 8 CTE 写入)', () => {
    bad('WITH t AS (SELECT 1) DELETE FROM t')
    bad('WITH t AS (SELECT 1) UPDATE t SET a = 1')
  })
  it('CTE 体内藏写语句', () => {
    bad('WITH t AS (INSERT INTO x VALUES (1)) SELECT * FROM t')
  })
  it('SELECT INTO OUTFILE/DUMPFILE', () => {
    bad("SELECT * FROM t INTO OUTFILE '/tmp/x'")
    bad("SELECT * FROM t INTO DUMPFILE '/tmp/x'")
    bad('SELECT * FROM t INTO @var')
  })
  it('行锁与用户锁', () => {
    bad('SELECT * FROM t FOR UPDATE')
    bad('SELECT * FROM t FOR SHARE')
    bad("SELECT GET_LOCK('k', 1)")
  })
  it('危险函数', () => {
    bad("SELECT LOAD_FILE('/etc/passwd')")
    bad('SELECT SLEEP(10)')
    bad('SELECT BENCHMARK(1000000, MD5(1))')
  })
  it('注释伪装的多语句 (注释剥离后仍拦截)', () => {
    bad('SELECT 1 /*;*/ ; SELECT 2')
  })
})
