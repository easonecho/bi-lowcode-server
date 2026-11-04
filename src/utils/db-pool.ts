/**
 * ============================================================================
 * BI 低代码平台 - 外部数据源连接池管理 (多数据库 Adapter 模式)
 * ============================================================================
 * 设计:
 * - 抽象 DbAdapter 接口 (query / testConnection / listTables / describeTable / release)
 * - MysqlAdapter   -> 生产可用 (mysql2)
 * - PostgresAdapter -> 占位 (需安装 `pg`)
 * - SqliteAdapter   -> 占位 (需安装 `better-sqlite3`)
 * - 通过 factory: getAdapter(type) 按类型路由, 避免上层 switch 散落
 *
 * 其它特性:
 * - 按数据源 ID 缓存 adapter 实例
 * - 支持查询超时 (默认 30s, mysql 已实现, pg/sqlite TODO)
 * - 支持只读校验 (全局, 不区分数据库类型)
 * ============================================================================
 */

import mysql, { Pool as MysqlPool, PoolOptions as MysqlPoolOptions } from 'mysql2/promise'
import { config } from '../config'
import { decrypt } from './crypto'
import { BizException } from './biz-error'
import { ErrorCode } from '../constants/error-code'
import logger from './logger'
import { assertSafeDbHost, assertSafeDbHostSync } from './network-guard'
import { assertReadOnlySql } from './sql-guard'

/** 查询超时 (毫秒) */
const QUERY_TIMEOUT = 30_000
/** 连接池大小 */
const CONNECTION_LIMIT = 5
/** 排队超时 (毫秒) */
const QUEUE_TIMEOUT = 10_000

/** 表字段结构 */
export interface TableField {
  name: string
  type: string
  nullable: boolean
  key: string
  defaultValue: string | null
  extra: string
  comment: string | null
}

/** 数据源连接信息 */
export interface DataSourceConfig {
  id: number
  type: string
  host: string
  port: number
  username: string
  password: string // 已解密的明文密码
  database: string
  options?: any
}

// ============================================================================
// DbAdapter 抽象
// ============================================================================
interface DbAdapter {
  readonly type: string

  /** 执行查询, 返回行数组 */
  query<T = any>(sql: string, values?: any[]): Promise<T[]>

  /** 测试连接 (一次性, 不经缓存池) */
  test(ds: Omit<DataSourceConfig, 'id'>): Promise<void>

  /** 列出当前库所有表名 */
  listTables(database: string): Promise<string[]>

  /** 获取表字段结构 */
  describeTable(database: string, table: string): Promise<TableField[]>

  /** 释放底层连接池/连接 */
  release(): Promise<void> | void
}

// ============================================================================
// MySQL Adapter (生产实现)
// ============================================================================
class MysqlAdapter implements DbAdapter {
  readonly type = 'mysql'
  private pool: MysqlPool

  constructor(private ds: DataSourceConfig) {
    // 🔑 只接受白名单内的连接参数，禁止 options 覆盖 host/user/database 或开启多语句执行
    const raw = (ds.options ?? {}) as Record<string, unknown>
    const safe: Record<string, unknown> = {}
    if (typeof raw.connectionLimit === 'number') safe.connectionLimit = raw.connectionLimit
    if (typeof raw.queueLimit === 'number') safe.queueLimit = raw.queueLimit
    if (typeof raw.connectTimeout === 'number') safe.connectTimeout = raw.connectTimeout
    if (typeof raw.charset === 'string') safe.charset = raw.charset
    if (typeof raw.timezone === 'string') safe.timezone = raw.timezone
    if (typeof raw.dateStrings === 'boolean') safe.dateStrings = raw.dateStrings

    const opts = {
      ...safe,
      host: ds.host,
      port: ds.port,
      user: ds.username,
      password: ds.password,
      database: ds.database,
      connectionLimit: (safe.connectionLimit as number | undefined) ?? CONNECTION_LIMIT,
      queueTimeout: QUEUE_TIMEOUT,
      connectTimeout: (safe.connectTimeout as number | undefined) ?? 5_000,
      charset: (safe.charset as string | undefined) ?? 'utf8mb4',
    } as MysqlPoolOptions
    this.pool = mysql.createPool(opts)
  }

  async query<T = any>(sql: string, values?: any[]): Promise<T[]> {
    const opts: any = { sql, timeout: QUERY_TIMEOUT }
    const [rows] =
      values && values.length > 0
        ? await this.pool.query(opts, values)
        : await this.pool.query(opts)
    return rows as T[]
  }

  static async test(ds: Omit<DataSourceConfig, 'id'>): Promise<void> {
    const conn = await mysql.createConnection({
      host: ds.host,
      port: ds.port,
      user: ds.username,
      password: ds.password,
      connectTimeout: 5_000,
    })
    try {
      await conn.ping()
    } finally {
      await conn.end()
    }
  }

  async test(ds: Omit<DataSourceConfig, 'id'>): Promise<void> {
    return MysqlAdapter.test(ds)
  }

  async listTables(database: string): Promise<string[]> {
    const [rows] = await this.pool.query(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [database],
    )
    return (rows as any[]).map((r) => r.TABLE_NAME)
  }

  async describeTable(database: string, table: string): Promise<TableField[]> {
    const sql =
      'SELECT COLUMN_NAME as `name`, COLUMN_TYPE as `type`, IS_NULLABLE as `nullable`, ' +
      'COLUMN_KEY as `col_key`, COLUMN_DEFAULT as `defaultValue`, EXTRA as `extra`, ' +
      'COLUMN_COMMENT as `comment` ' +
      'FROM INFORMATION_SCHEMA.COLUMNS ' +
      'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ' +
      'ORDER BY ORDINAL_POSITION'
    const [rows] = await this.pool.query(sql, [database, table])
    return (rows as any[]).map((r) => ({
      name: String(r.name),
      type: String(r.type),
      nullable: String(r.nullable) === 'YES',
      key: String(r.col_key || ''),
      defaultValue:
        r.defaultValue === null || r.defaultValue === undefined ? null : String(r.defaultValue),
      extra: String(r.extra || ''),
      comment: r.comment === null || r.comment === undefined ? null : String(r.comment),
    }))
  }

  async release(): Promise<void> {
    await this.pool.end().catch(() => {})
  }

  /**
   * 判定 mysql 连接级错误 (供外部清理缓存)
   */
  static isConnectionError(err: any): boolean {
    const code = err?.code || ''
    return ['ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR'].includes(code)
  }
}

// ============================================================================
// PostgreSQL Adapter (占位实现)
// ============================================================================
// 要启用 PostgreSQL 支持, 请:
//   1) npm install pg @types/pg
//   2) 取消下面 import pg from 'pg' 注释, 并实现 Pool 调用
//
// import pg from 'pg';

class PostgresAdapter implements DbAdapter {
  readonly type = 'postgresql'

  constructor(ds: DataSourceConfig) {
    // TODO: 使用 pg.Pool(ds: { host, port, user, password, database, max: CONNECTION_LIMIT })
    void ds
    throw notSupported('postgresql')
  }

  query<T = any>(): Promise<T[]> {
    throw notSupported('postgresql')
  }

  async test(): Promise<void> {
    throw notSupported('postgresql')
  }

  static async test(): Promise<void> {
    throw notSupported('postgresql')
  }

  listTables(): Promise<string[]> {
    throw notSupported('postgresql')
  }

  describeTable(): Promise<TableField[]> {
    throw notSupported('postgresql')
  }

  release(): void {
    /* noop */
  }
}

// ============================================================================
// SQLite Adapter (占位实现)
// ============================================================================
// 要启用 SQLite 支持, 请:
//   1) npm install better-sqlite3 @types/better-sqlite3
//   2) 按数据库绝对路径打开: new Database(ds.database)
//
// import Database from 'better-sqlite3';

class SqliteAdapter implements DbAdapter {
  readonly type = 'sqlite'

  constructor(ds: DataSourceConfig) {
    // SQLite 通常不需要 host/port/user/password, database 字段当文件路径
    void ds
    throw notSupported('sqlite')
  }

  query<T = any>(): Promise<T[]> {
    throw notSupported('sqlite')
  }

  async test(): Promise<void> {
    throw notSupported('sqlite')
  }

  static async test(): Promise<void> {
    throw notSupported('sqlite')
  }

  listTables(): Promise<string[]> {
    throw notSupported('sqlite')
    // 参考 SQL:
    //   SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
    //   ORDER BY name;
  }

  describeTable(): Promise<TableField[]> {
    throw notSupported('sqlite')
  }

  release(): void {
    /* noop */
  }
}

// ============================================================================
// 通用 helper
// ============================================================================
function notSupported(type: string): BizException {
  const guide: Record<string, string> = {
    postgresql: '请安装 pg 依赖: npm install pg @types/pg 并解除 PostgresAdapter 注释',
    sqlite:
      '请安装 better-sqlite3 依赖: npm install better-sqlite3 @types/better-sqlite3 并解除 SqliteAdapter 注释',
  }
  const message = `数据源类型「${type}」暂未启用。${guide[type] || ''}`
  logger.warn({ type }, message)
  return new BizException(ErrorCode.DATASOURCE_TYPE_NOT_SUPPORTED, message)
}

// ============================================================================
// 缓存层 + 对外导出 API (保持与旧签名一致, 无破坏性)
// ============================================================================

const adapterCache = new Map<number, AdapterCacheEntry>()

interface AdapterCacheEntry {
  adapter: DbAdapter
  lastUsedAt: number
  /** 正在使用该 adapter 的查询数, 避免回收正在执行的连接池 */
  active: number
}

function createAdapter(ds: DataSourceConfig): DbAdapter {
  switch (ds.type) {
    case 'mysql':
    case 'mysql2':
      return new MysqlAdapter(ds)
    case 'postgres':
    case 'postgresql':
      return new PostgresAdapter(ds)
    case 'sqlite':
    case 'sqlite3':
      return new SqliteAdapter(ds)
    default:
      throw notSupported(ds.type)
  }
}

/**
 * 连接池数量超过上限时, 按 LRU 释放最久未使用且空闲的 adapter,
 * 避免接入大量数据源后 MySQL 连接数被无限放大。
 */
function evictExcessAdapters(): void {
  while (adapterCache.size > config.dbPoolMaxPools) {
    let victimId: number | null = null
    let oldest = Number.POSITIVE_INFINITY
    for (const [id, entry] of adapterCache) {
      if (entry.active === 0 && entry.lastUsedAt < oldest) {
        oldest = entry.lastUsedAt
        victimId = id
      }
    }
    if (victimId === null) return // 全部在用, 等查询结束后再回收
    const victim = adapterCache.get(victimId)
    adapterCache.delete(victimId)
    if (victim) Promise.resolve(victim.adapter.release()).catch(() => {})
    logger.warn(
      { datasourceId: victimId, maxPools: config.dbPoolMaxPools },
      '外部数据源连接池数量超限, 已释放最久未使用的空闲连接池',
    )
  }
}

function acquireAdapterEntry(ds: DataSourceConfig): AdapterCacheEntry {
  // SSRF 纵深防御: 同步字面校验 (环回/内网 IP/危险主机名), DNS 级校验在异步入口
  assertSafeDbHostSync(ds.host)
  let entry = adapterCache.get(ds.id)
  if (!entry) {
    entry = { adapter: createAdapter(ds), lastUsedAt: Date.now(), active: 0 }
    adapterCache.set(ds.id, entry)
    evictExcessAdapters()
  }
  entry.active += 1
  entry.lastUsedAt = Date.now()
  return entry
}

function releaseAdapterEntry(entry: AdapterCacheEntry): void {
  entry.active = Math.max(0, entry.active - 1)
  entry.lastUsedAt = Date.now()
  evictExcessAdapters()
}

/**
 * 获取数据源 DbAdapter (带缓存)
 * 历史兼容: 导出仍叫 getPool, 但返回 Adapter (内部调用方可按需要直接用 query)
 */
export function getAdapter(ds: DataSourceConfig): DbAdapter {
  // SSRF 纵深防御: 同步字面校验 (环回/内网 IP/危险主机名), DNS 级校验在异步入口
  assertSafeDbHostSync(ds.host)
  let entry = adapterCache.get(ds.id)
  if (!entry) {
    entry = { adapter: createAdapter(ds), lastUsedAt: Date.now(), active: 0 }
    adapterCache.set(ds.id, entry)
    evictExcessAdapters()
  }
  entry.lastUsedAt = Date.now()
  return entry.adapter
}

/** @deprecated 历史兼容: 旧代码调用 getPool -> 返回的是 mysql Pool。请改用 getAdapter(ds).query() */
export function getPool(ds: DataSourceConfig): MysqlPool {
  if (ds.type !== 'mysql' && ds.type !== 'mysql2') {
    throw notSupported(ds.type)
  }
  const adapter = getAdapter(ds) as unknown as { pool: MysqlPool }
  return adapter.pool
}

/**
 * 执行查询 (带超时 + 只读校验 + 参数化)
 */
export async function executeQuery<T = any>(
  ds: DataSourceConfig,
  sql: string,
  values?: any[] | boolean,
  readonly: boolean = true,
): Promise<T[]> {
  // 兼容旧签名: executeQuery(ds, sql, true/false)
  if (typeof values === 'boolean') {
    readonly = values
    values = undefined
  }

  // SSRF 防护: 出站连接前校验主机 (含 DNS 解析, 结果缓存 5 分钟)
  await assertSafeDbHost(ds.host)

  if (readonly) {
    assertReadonlyQuery(sql)
  }

  const entry = acquireAdapterEntry(ds)
  const startedAt = Date.now()
  try {
    const rows = await entry.adapter.query<T>(sql, values as any[] | undefined)
    const durationMs = Date.now() - startedAt
    if (config.slowQueryMs > 0 && durationMs >= config.slowQueryMs) {
      logger.warn(
        {
          module: 'db-pool',
          datasourceId: ds.id,
          type: ds.type,
          durationMs,
          rowCount: Array.isArray(rows) ? rows.length : undefined,
          sql: sql.replace(/\s+/g, ' ').slice(0, 300),
        },
        '外部数据源慢查询',
      )
    }
    return rows
  } catch (err: any) {
    if (ds.type === 'mysql' && MysqlAdapter.isConnectionError(err)) {
      releasePool(ds.id)
    }
    throw err
  } finally {
    releaseAdapterEntry(entry)
  }
}

/**
 * 测试数据源连接 (不缓存)
 */
export async function testConnection(ds: Omit<DataSourceConfig, 'id'>): Promise<void> {
  // SSRF 防护: 测试连接同样不允许触达内网/保留地址
  await assertSafeDbHost(ds.host)
  switch (ds.type) {
    case 'mysql':
    case 'mysql2':
      return MysqlAdapter.test(ds)
    case 'postgres':
    case 'postgresql':
      return PostgresAdapter.test()
    case 'sqlite':
    case 'sqlite3':
      return SqliteAdapter.test()
    default:
      throw notSupported(ds.type)
  }
}

/**
 * 获取所有表名
 */
export async function getTableNames(ds: DataSourceConfig): Promise<string[]> {
  await assertSafeDbHost(ds.host)
  const entry = acquireAdapterEntry(ds)
  try {
    return await entry.adapter.listTables(ds.database)
  } finally {
    releaseAdapterEntry(entry)
  }
}

/**
 * 获取表字段结构
 */
export async function getTableFields(ds: DataSourceConfig, table: string): Promise<TableField[]> {
  await assertSafeDbHost(ds.host)
  const entry = acquireAdapterEntry(ds)
  try {
    return await entry.adapter.describeTable(ds.database, table)
  } finally {
    releaseAdapterEntry(entry)
  }
}

/**
 * 释放指定数据源的底层连接
 */
export function releasePool(datasourceId: number): void {
  const entry = adapterCache.get(datasourceId)
  if (entry) {
    Promise.resolve(entry.adapter.release()).catch(() => {})
    adapterCache.delete(datasourceId)
  }
}

/**
 * 释放所有连接池 (优雅关闭时调用)
 */
export async function releaseAllPools(): Promise<void> {
  const all = Array.from(adapterCache.values())
  adapterCache.clear()
  await Promise.all(all.map((e) => Promise.resolve(e.adapter.release()).catch(() => {})))
}

/**
 * 只读校验: 委托给独立的 sql-guard 校验器
 * 覆盖: 注释/字符串剥离、多语句、WITH...DELETE、SELECT INTO OUTFILE、
 * CALL/PREPARE、GET_LOCK/SLEEP/LOAD_FILE 等绕过面 (详见 src/utils/sql-guard.ts)
 */
function assertReadonlyQuery(sql: string): void {
  assertReadOnlySql(sql)
}

/**
 * 从加密的密码解密出明文
 */
export function decryptPassword(encrypted: string): string {
  try {
    return decrypt(encrypted)
  } catch {
    return encrypted
  }
}
