/**
 * ============================================================================
 * 乱码数据修复脚本
 * ============================================================================
 * 背景: 历史上部分数据通过非 UTF-8 客户端(如 PowerShell 5 默认编码)写入,
 *       中文被替换为 "?" 或 U+FFFD, 导致菜单/看板/数据集等页面显示乱码。
 *
 * 修复策略:
 *   1. 能从正常数据推导的: 直接修复
 *      - 菜单 #1035~1038: 与同路径正常菜单重复 -> 软删除
 *      - 岗位 FE_001: 参照 BE_001 命名规则恢复
 *      - 系统配置 site.title: 恢复为站点默认标题
 *      - 数据集 #3: 与数据集 #7 描述/SQL 完全一致 -> 复用其名称
 *      - 看板 #26: 与模板 #2 组件结构完全一致 -> 按组件逐字段回填
 *      - 看板 #14: 组件数据与看板 #13/#6 一致 -> 复用其名称/类目/系列名
 *      - 看板分组 #1: 原文不可恢复 -> 使用中性名称"未命名分组"
 *   2. 无法推导的: 仅报告, 不猜测
 *
 * 运行方式:
 *   npx tsx prisma/fix-mojibake.ts          # 预览(默认, 不写库)
 *   npx tsx prisma/fix-mojibake.ts --apply  # 实际写入
 * ============================================================================
 */

import 'dotenv/config'
import { Prisma, PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')

interface SeriesDef {
  name?: string
  seriesName?: string
  data?: unknown
  [key: string]: unknown
}

interface ChartProps {
  categories?: string[]
  barSeries?: SeriesDef
  lineSeries?: SeriesDef
  series?: SeriesDef[]
  seriesStyles?: SeriesDef[]
  [key: string]: unknown
}

interface LayoutComponent {
  id?: string
  type?: string
  name?: string
  props?: ChartProps
  [key: string]: unknown
}

interface Layout {
  components?: LayoutComponent[]
  [key: string]: unknown
}

const changes: string[] = []

function print(line: string): void {
  process.stdout.write(`${line}\n`)
}

function isCorrupted(value: unknown): value is string {
  return typeof value === 'string' && (value.includes('?') || value.includes('\uFFFD'))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function record(message: string): void {
  changes.push(message)
  print(`${APPLY ? '[修复]' : '[预览]'} ${message}`)
}

function reportUnresolved(message: string): void {
  print(`[待确认] ${message}`)
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** 用 source 覆盖 target 中乱码的字符串, 两者结构需一致 */
function replaceCorrupted(target: unknown, source: unknown, path: string): unknown {
  if (typeof target === 'string') {
    if (isCorrupted(target) && typeof source === 'string' && !isCorrupted(source)) {
      record(`${path}: ${JSON.stringify(target)} -> ${JSON.stringify(source)}`)
      return source
    }
    return target
  }
  if (Array.isArray(target)) {
    if (!Array.isArray(source)) return target
    return target.map((item, index) => replaceCorrupted(item, source[index], `${path}[${index}]`))
  }
  if (isPlainObject(target) && isPlainObject(source)) {
    const next: Record<string, unknown> = { ...target }
    for (const key of Object.keys(target)) {
      next[key] = replaceCorrupted(target[key], source[key], `${path}.${key}`)
    }
    return next
  }
  return target
}

/** 当前值为乱码且参考值正常时, 覆盖字符串字段 */
function copyField(
  holder: Record<string, unknown> | undefined,
  key: string,
  source: unknown,
  path: string,
): boolean {
  if (!holder || typeof source !== 'string' || isCorrupted(source)) return false
  if (!isCorrupted(holder[key])) return false
  record(`${path}.${key}: ${JSON.stringify(holder[key])} -> ${JSON.stringify(source)}`)
  holder[key] = source
  return true
}

/** 按下标回填字符串数组中的乱码项 */
function copyStringArray(
  holder: Record<string, unknown> | undefined,
  key: string,
  source: string[] | undefined,
  path: string,
): boolean {
  if (!holder || !Array.isArray(source)) return false
  const current = holder[key]
  if (!Array.isArray(current)) return false
  let changed = false
  current.forEach((item, index) => {
    const next = source[index]
    if (isCorrupted(item) && typeof next === 'string' && !isCorrupted(next)) {
      record(`${path}.${key}[${index}]: ${JSON.stringify(item)} -> ${JSON.stringify(next)}`)
      current[index] = next
      changed = true
    }
  })
  return changed
}

// ============================================================================
// 1. 菜单: 删除非 UTF-8 脚本写入的重复乱码菜单
// ============================================================================
async function fixMenus(): Promise<void> {
  const ids = [1035, 1036, 1037, 1038]
  const rows = await prisma.menu.findMany({ where: { id: { in: ids }, deleted: false } })
  if (rows.length === 0) {
    print('菜单: 未发现待处理的乱码菜单')
    return
  }
  // 乱码菜单的 path 缺少前导 "/"（如 system/configs），与正常菜单 /system/configs 指向同一路由
  const normalizePath = (value: string | null): string => (value ?? '').replace(/^\/+/, '')
  const healthyMenus = await prisma.menu.findMany({
    where: { deleted: false, id: { notIn: ids } },
    orderBy: { id: 'asc' },
  })
  for (const menu of rows) {
    if (!isCorrupted(menu.name) || !menu.path) {
      reportUnresolved(`菜单 #${menu.id} 名称非乱码或缺少 path, 跳过`)
      continue
    }
    const healthy = healthyMenus.find(
      (item) => !isCorrupted(item.name) && normalizePath(item.path) === normalizePath(menu.path),
    )
    if (!healthy) {
      reportUnresolved(`菜单 #${menu.id}(${JSON.stringify(menu.name)}) 未找到同路径正常菜单, 跳过`)
      continue
    }
    record(`菜单 #${menu.id} ${JSON.stringify(menu.name)} 与 #${healthy.id}(${healthy.name}) 重复 -> 软删除`)
    if (APPLY) {
      await prisma.menu.update({ where: { id: menu.id }, data: { deleted: true } })
    }
  }
}

// ============================================================================
// 2. 岗位: FE_001 参照 BE_001 的命名规则恢复
// ============================================================================
async function fixPositions(): Promise<void> {
  const row = await prisma.position.findFirst({ where: { code: 'FE_001', tenantId: 1 } })
  if (!row) {
    print('岗位: 未找到 FE_001')
    return
  }
  if (!isCorrupted(row.name) && !isCorrupted(row.description)) {
    print('岗位: FE_001 数据正常')
    return
  }
  const name = isCorrupted(row.name) ? '前端工程师' : row.name
  const description = isCorrupted(row.description) ? '前端开发岗位' : row.description
  record(`岗位 #${row.id}(FE_001): ${JSON.stringify(row.name)} -> ${JSON.stringify(name)}`)
  if (APPLY) {
    await prisma.position.update({ where: { id: row.id }, data: { name, description } })
  }
}

// ============================================================================
// 3. 系统配置: site.title 恢复默认站点标题
// ============================================================================
async function fixSystemConfig(): Promise<void> {
  const row = await prisma.systemConfig.findUnique({
    where: { tenantId_configKey: { tenantId: 1, configKey: 'site.title' } },
  })
  if (!row) {
    print('系统配置: 未找到 site.title')
    return
  }
  if (!isCorrupted(row.configName) && !isCorrupted(row.configValue)) {
    print('系统配置: site.title 数据正常')
    return
  }
  const configName = isCorrupted(row.configName) ? '站点标题' : row.configName
  const configValue = isCorrupted(row.configValue) ? 'BI 低代码平台' : row.configValue
  record(
    `系统配置 site.title: ${JSON.stringify(row.configName)} / ${JSON.stringify(row.configValue)} -> ${JSON.stringify(configName)} / ${JSON.stringify(configValue)}`,
  )
  if (APPLY) {
    await prisma.systemConfig.update({ where: { id: row.id }, data: { configName, configValue } })
  }
}

// ============================================================================
// 4. 数据集: #3 与 #7 描述/SQL 完全一致, 复用名称
// ============================================================================
async function fixDataset(): Promise<void> {
  const target = await prisma.dataset.findUnique({ where: { id: 3 } })
  const reference = await prisma.dataset.findUnique({ where: { id: 7 } })
  if (!target) {
    print('数据集: 未找到 #3')
    return
  }
  if (!isCorrupted(target.name)) {
    print('数据集: #3 名称正常')
    return
  }
  if (!reference || isCorrupted(reference.name) || reference.sql !== target.sql) {
    reportUnresolved('数据集 #3 名称乱码, 但缺少同 SQL 的正常参照, 跳过')
    return
  }
  record(`数据集 #${target.id}: ${JSON.stringify(target.name)} -> ${JSON.stringify(reference.name)}`)
  if (APPLY) {
    await prisma.dataset.update({ where: { id: target.id }, data: { name: reference.name } })
  }
}

// ============================================================================
// 5. 看板分组: 原文不可恢复, 使用中性占位
// ============================================================================
async function fixDashboardGroup(): Promise<void> {
  const row = await prisma.dashboardGroup.findUnique({ where: { id: 1 } })
  if (!row) {
    print('看板分组: 未找到 #1')
    return
  }
  if (!isCorrupted(row.name) && !isCorrupted(row.description)) {
    print('看板分组: #1 数据正常')
    return
  }
  record(`看板分组 #${row.id}: ${JSON.stringify(row.name)} -> "未命名分组", 描述置空(原文不可恢复)`)
  if (APPLY) {
    await prisma.dashboardGroup.update({
      where: { id: row.id },
      data: { name: '未命名分组', description: null },
    })
  }
}

// ============================================================================
// 6. 看板 #26: 与模板 #2 组件结构完全一致, 逐字段回填乱码
// ============================================================================
async function fixDashboard26(): Promise<void> {
  const target = await prisma.dashboard.findUnique({ where: { id: 26 } })
  const template = await prisma.dashboardTemplate.findUnique({ where: { id: 2 } })
  if (!target?.layout || !template?.layout) {
    print('看板 #26: 缺少看板或模板布局, 跳过')
    return
  }
  const targetLayout = target.layout as unknown as Layout
  const sourceLayout = template.layout as unknown as Layout
  const targetIds = (targetLayout.components ?? []).map((item) => item.id).join(',')
  const sourceIds = (sourceLayout.components ?? []).map((item) => item.id).join(',')
  if (!targetIds || targetIds !== sourceIds) {
    reportUnresolved('看板 #26 与模板 #2 组件结构不一致, 跳过自动修复')
    return
  }
  const before = JSON.stringify(targetLayout)
  const repaired = replaceCorrupted(targetLayout, sourceLayout, 'dashboard#26.layout') as Layout
  if (JSON.stringify(repaired) === before) {
    print('看板 #26: 未发现可修复的乱码字段')
    return
  }
  if (APPLY) {
    await prisma.dashboard.update({
      where: { id: target.id },
      data: { layout: repaired as unknown as Prisma.InputJsonValue },
    })
  }
}

// ============================================================================
// 7. 看板 #14: 组件数据与 #13(组合图) / #6(柱状图) 完全一致, 复用其文本
// ============================================================================
async function fixDashboard14(): Promise<void> {
  const target = await prisma.dashboard.findUnique({ where: { id: 14 } })
  const comboRef = await prisma.dashboard.findUnique({ where: { id: 13 } })
  const barRef = await prisma.dashboard.findUnique({ where: { id: 6 } })
  if (!target?.layout || !comboRef?.layout || !barRef?.layout) {
    print('看板 #14: 缺少看板或参照看板布局, 跳过')
    return
  }
  const layout = JSON.parse(JSON.stringify(target.layout)) as Layout
  const combo = (layout.components ?? []).find((item) => item.type === 'combo-chart')
  const bar = (layout.components ?? []).find((item) => item.type === 'bar-chart')
  const comboSource = ((comboRef.layout as unknown as Layout).components ?? []).find(
    (item) => item.type === 'combo-chart',
  )
  const barSource = ((barRef.layout as unknown as Layout).components ?? []).find(
    (item) => item.type === 'bar-chart',
  )
  const before = JSON.stringify(layout)

  if (combo?.props && comboSource?.props) {
    const sameData =
      sameJson(combo.props.barSeries?.data, comboSource.props.barSeries?.data) &&
      sameJson(combo.props.lineSeries?.data, comboSource.props.lineSeries?.data)
    if (sameData) {
      copyField(combo, 'name', comboSource.name, 'dashboard#14.components[0]')
      copyStringArray(
        combo.props,
        'categories',
        comboSource.props.categories,
        'dashboard#14.components[0].props',
      )
      copyField(
        combo.props.barSeries,
        'name',
        comboSource.props.barSeries?.name,
        'dashboard#14.components[0].props.barSeries',
      )
      copyField(
        combo.props.lineSeries,
        'name',
        comboSource.props.lineSeries?.name,
        'dashboard#14.components[0].props.lineSeries',
      )
    } else {
      reportUnresolved('看板 #14 组合图数据与 #13 不一致, 跳过该组件')
    }
  }

  if (bar?.props && barSource?.props && Array.isArray(bar.props.series)) {
    const sourceSeries = barSource.props.series
    const sameData =
      Array.isArray(sourceSeries) &&
      bar.props.series.length === sourceSeries.length &&
      bar.props.series.every((item, index) => sameJson(item.data, sourceSeries[index]?.data))
    if (sameData) {
      copyField(bar, 'name', barSource.name, 'dashboard#14.components[1]')
      copyStringArray(
        bar.props,
        'categories',
        barSource.props.categories,
        'dashboard#14.components[1].props',
      )
      bar.props.series.forEach((item, index) => {
        copyField(
          item,
          'name',
          sourceSeries?.[index]?.name,
          `dashboard#14.components[1].props.series[${index}]`,
        )
      })
      if (Array.isArray(bar.props.seriesStyles) && Array.isArray(barSource.props.seriesStyles)) {
        bar.props.seriesStyles.forEach((item, index) => {
          copyField(
            item,
            'seriesName',
            barSource.props.seriesStyles?.[index]?.seriesName,
            `dashboard#14.components[1].props.seriesStyles[${index}]`,
          )
        })
      }
    } else {
      reportUnresolved('看板 #14 柱状图数据与 #6 不一致, 跳过该组件')
    }
  }

  if (JSON.stringify(layout) === before) {
    print('看板 #14: 未发现可自动修复的乱码字段')
    return
  }
  if (APPLY) {
    await prisma.dashboard.update({
      where: { id: target.id },
      data: { layout: layout as unknown as Prisma.InputJsonValue },
    })
  }
}

// ============================================================================
// 8. 扫描残留乱码, 输出人工确认清单
// ============================================================================
function findCorruptedStrings(value: unknown, path: string, out: string[]): void {
  if (typeof value === 'string') {
    if (isCorrupted(value)) out.push(`${path}=${JSON.stringify(value)}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findCorruptedStrings(item, `${path}[${index}]`, out))
    return
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) findCorruptedStrings(value[key], `${path}.${key}`, out)
  }
}

async function reportRemaining(): Promise<void> {
  const remaining: string[] = []
  const add = (label: string, field: string, value: unknown): void => {
    const hit: string[] = []
    findCorruptedStrings(value, field, hit)
    if (hit.length > 0) {
      const brief = hit.slice(0, 3).join('; ')
      remaining.push(`${label}: ${brief}${hit.length > 3 ? ` ...(${hit.length} 处)` : ''}`)
    }
  }

  const [menus, positions, configs, datasets, groups, dashboards, templates] = await Promise.all([
    prisma.menu.findMany(),
    prisma.position.findMany(),
    prisma.systemConfig.findMany(),
    prisma.dataset.findMany(),
    prisma.dashboardGroup.findMany(),
    prisma.dashboard.findMany(),
    prisma.dashboardTemplate.findMany(),
  ])
  for (const row of menus) {
    add(`menus #${row.id}${row.deleted ? ' (已软删除)' : ''}`, 'name', row.name)
  }
  for (const row of positions) {
    add(`positions #${row.id}`, 'name', row.name)
    add(`positions #${row.id}`, 'description', row.description)
  }
  for (const row of configs) {
    add(`system_configs #${row.id}`, 'configName', row.configName)
    add(`system_configs #${row.id}`, 'configValue', row.configValue)
  }
  for (const row of datasets) {
    add(`datasets #${row.id}`, 'name', row.name)
    add(`datasets #${row.id}`, 'description', row.description)
  }
  for (const row of groups) {
    add(`dashboard_groups #${row.id}`, 'name', row.name)
    add(`dashboard_groups #${row.id}`, 'description', row.description)
  }
  for (const row of dashboards) {
    const prefix = row.deleted ? ' (已软删除)' : ''
    add(`dashboards #${row.id}${prefix}`, 'name', row.name)
    add(`dashboards #${row.id}${prefix}`, 'layout', row.layout)
  }
  for (const row of templates) {
    add(`dashboard_templates #${row.id}`, 'name', row.name)
    add(`dashboard_templates #${row.id}`, 'layout', row.layout)
  }

  print('')
  if (remaining.length === 0) {
    print('残留检查: 未发现乱码')
    return
  }
  print(`残留检查: 仍有 ${remaining.length} 处乱码无法自动恢复, 请人工确认:`)
  remaining.forEach((item) => print(`  - ${item}`))
}

async function main(): Promise<void> {
  print(`乱码数据修复${APPLY ? '(写入模式)' : '(预览模式, 使用 --apply 写库)'}`)
  print('')
  await fixMenus()
  await fixPositions()
  await fixSystemConfig()
  await fixDataset()
  await fixDashboardGroup()
  await fixDashboard26()
  await fixDashboard14()
  print('')
  print(`共 ${changes.length} 项变更${APPLY ? '已写入' : '待写入'}`)
  if (APPLY) {
    await reportRemaining()
  }
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
