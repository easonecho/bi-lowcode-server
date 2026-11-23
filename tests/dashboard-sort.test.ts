/**
 * 看板列表排序工具单测
 */
import { describe, it, expect } from 'vitest'
import {
  buildDashboardOrderBy,
  resolveDashboardSortBy,
  DASHBOARD_SORT_FIELDS,
} from '../src/utils/dashboard-sort'

describe('resolveDashboardSortBy', () => {
  it('白名单字段原样返回', () => {
    for (const field of DASHBOARD_SORT_FIELDS) {
      expect(resolveDashboardSortBy(field)).toBe(field)
    }
  })

  it('缺省或非法字段回落到 createdAt', () => {
    expect(resolveDashboardSortBy()).toBe('createdAt')
    expect(resolveDashboardSortBy(null)).toBe('createdAt')
    expect(resolveDashboardSortBy('updated_at')).toBe('createdAt')
    expect(resolveDashboardSortBy('layout')).toBe('createdAt')
  })
})

describe('buildDashboardOrderBy', () => {
  it('默认按创建时间倒序', () => {
    expect(buildDashboardOrderBy()).toEqual({ createdAt: 'desc' })
  })

  it('支持最近更新倒序', () => {
    expect(buildDashboardOrderBy('updatedAt')).toEqual({ updatedAt: 'desc' })
  })

  it('名称按正序', () => {
    expect(buildDashboardOrderBy('name')).toEqual({ name: 'asc' })
  })

  it('非法值回落默认排序', () => {
    expect(buildDashboardOrderBy('unknown')).toEqual({ createdAt: 'desc' })
  })
})
