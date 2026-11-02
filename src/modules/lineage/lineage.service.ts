/**
 * 数据血缘模块 Service (P2-3)
 *
 * 聚合三类节点并生成边:
 *   数据源 → 数据集 (dataset.datasourceId)
 *   数据集 → 看板 (dashboard.layout.components[].dataSource.datasetId)
 *
 * 数据范围受租户 + Role.dsType 约束 (与列表接口一致)。
 */
import { prisma } from '../../config/prisma'
import { getTenantId } from '../../utils/request-context'
import { buildDataScopeWhere } from '../../utils/data-scope'

export type LineageNodeKind = 'datasource' | 'dataset' | 'dashboard'

export interface LineageQuery {
  keyword?: string
  /** 聚焦到某个数据集: 仅保留其数据源、自身与下游看板 */
  datasetId?: number
  /** 聚焦到某个看板: 仅保留其上游数据集与数据源 */
  dashboardId?: number
}

export interface LineageNode {
  id: string
  kind: LineageNodeKind
  name: string
  /** 附加信息: 数据源类型 / 数据集类型 / 看板组件数 */
  meta?: string
}

export interface LineageEdge {
  source: string
  target: string
  /** 数据集→看板时的组件摘要 */
  label?: string
}

interface LayoutComponent {
  name?: string
  type?: string
  dataSource?: { datasetId?: number | null }
}

export async function getLineage(opts: LineageQuery = {}) {
  const tenantId = getTenantId()
  const scope = await buildDataScopeWhere()
  const keyword = opts.keyword?.trim().toLowerCase() ?? ''

  const [datasets, dashboards] = await Promise.all([
    prisma.dataset.findMany({
      where: { tenantId, deleted: false, ...scope },
      select: {
        id: true,
        name: true,
        type: true,
        datasourceId: true,
        datasource: { select: { id: true, name: true, type: true } },
      },
    }),
    prisma.dashboard.findMany({
      where: { tenantId, deleted: false, ...scope },
      select: { id: true, name: true, layout: true },
    }),
  ])

  const nodes: LineageNode[] = []
  const edges: LineageEdge[] = []
  const seenDatasources = new Set<number>()

  for (const ds of datasets) {
    if (ds.datasourceId && ds.datasource && !seenDatasources.has(ds.datasource.id)) {
      seenDatasources.add(ds.datasource.id)
      nodes.push({
        id: `datasource-${ds.datasource.id}`,
        kind: 'datasource',
        name: ds.datasource.name,
        meta: ds.datasource.type,
      })
    }
    nodes.push({
      id: `dataset-${ds.id}`,
      kind: 'dataset',
      name: ds.name,
      meta: ds.type === 'file' ? '文件数据集' : 'SQL 数据集',
    })
    if (ds.datasourceId) {
      edges.push({
        source: `datasource-${ds.datasourceId}`,
        target: `dataset-${ds.id}`,
      })
    }
  }

  for (const d of dashboards) {
    const components = (d.layout as { components?: LayoutComponent[] } | null)?.components
    const list = Array.isArray(components) ? components : []
    for (const [datasetId, comps] of groupComponentsByDataset(list)) {
      if (!datasets.some((x) => x.id === datasetId)) continue // 数据范围外/已删除数据集不建边
      edges.push({
        source: `dataset-${datasetId}`,
        target: `dashboard-${d.id}`,
        label: summarizeComponents(comps),
      })
    }
    if (edges.some((e) => e.target === `dashboard-${d.id}`)) {
      nodes.push({
        id: `dashboard-${d.id}`,
        kind: 'dashboard',
        name: d.name,
        meta: `${list.filter((c) => c.dataSource?.datasetId).length} 个数据组件`,
      })
    }
  }

  // 聚焦: 数据集页/看板页入口只展示与当前对象相关的子图
  let scopedNodes = nodes
  let scopedEdges = edges
  const focusId = opts.datasetId
    ? `dataset-${opts.datasetId}`
    : opts.dashboardId
      ? `dashboard-${opts.dashboardId}`
      : null
  if (focusId) {
    const focused = collectFocusSubgraph(nodes, edges, focusId)
    scopedNodes = focused.nodes
    scopedEdges = focused.edges
  }

  // 关键字过滤: 仅保留命中的节点及两端都保留的边
  if (keyword) {
    const kept = new Set(
      scopedNodes.filter((n) => n.name.toLowerCase().includes(keyword)).map((n) => n.id),
    )
    const keptNodes = scopedNodes.filter((n) => kept.has(n.id))
    const keptEdges = scopedEdges.filter((e) => kept.has(e.source) && kept.has(e.target))
    return { nodes: keptNodes, edges: keptEdges, stats: buildStats(keptNodes, keptEdges) }
  }

  return {
    nodes: scopedNodes,
    edges: scopedEdges,
    stats: buildStats(scopedNodes, scopedEdges),
  }
}

/** 按聚焦节点裁剪子图: 数据集向下到看板, 看板向上到数据源 */
function collectFocusSubgraph(
  nodes: LineageNode[],
  edges: LineageEdge[],
  focusId: string,
): { nodes: LineageNode[]; edges: LineageEdge[] } {
  const focus = nodes.find((n) => n.id === focusId)
  if (!focus) return { nodes: [], edges: [] }

  const ids = new Set<string>([focusId])
  if (focus.kind === 'dataset') {
    for (const e of edges) {
      if (e.target === focusId) ids.add(e.source)
      if (e.source === focusId) ids.add(e.target)
    }
  } else if (focus.kind === 'dashboard') {
    const datasetIds = edges.filter((e) => e.target === focusId).map((e) => e.source)
    for (const id of datasetIds) ids.add(id)
    for (const e of edges) {
      if (datasetIds.includes(e.target)) ids.add(e.source)
    }
  }

  return {
    nodes: nodes.filter((n) => ids.has(n.id)),
    edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)),
  }
}

function groupComponentsByDataset(components: LayoutComponent[]): Map<number, LayoutComponent[]> {
  const map = new Map<number, LayoutComponent[]>()
  for (const c of components) {
    const id = c?.dataSource?.datasetId
    if (typeof id !== 'number' || !Number.isFinite(id)) continue
    const list = map.get(id) ?? []
    list.push(c)
    map.set(id, list)
  }
  return map
}

function summarizeComponents(components: LayoutComponent[]): string {
  const names = components
    .map((c) => c?.name || c?.type)
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
  if (names.length === 0) return `${components.length} 个组件`
  const head = names.slice(0, 3).join('、')
  return names.length > 3 ? `${head} 等 ${names.length} 个组件` : head
}

function buildStats(nodes: LineageNode[], edges: LineageEdge[]) {
  return {
    datasourceCount: nodes.filter((n) => n.kind === 'datasource').length,
    datasetCount: nodes.filter((n) => n.kind === 'dataset').length,
    dashboardCount: nodes.filter((n) => n.kind === 'dashboard').length,
    edgeCount: edges.length,
  }
}

export const lineageService = { getLineage }
