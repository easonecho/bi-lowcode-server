import { describe, expect, it } from 'vitest'
import {
  findComponentInLayout,
  canManageComment,
} from '../src/modules/dashboard/dashboard-comment.helpers'

describe('findComponentInLayout', () => {
  const layout = {
    version: '1.0',
    canvas: {},
    guides: [],
    components: [{ id: 'comp-1' }, { id: 'comp-2' }],
  }

  it('命中已存在的组件 ID', () => {
    expect(findComponentInLayout(layout, 'comp-1')).toBe(true)
  })

  it('组件 ID 不存在时返回 false', () => {
    expect(findComponentInLayout(layout, 'comp-404')).toBe(false)
  })

  it('layout / components 缺失或类型异常时返回 false', () => {
    expect(findComponentInLayout(null, 'comp-1')).toBe(false)
    expect(findComponentInLayout({}, 'comp-1')).toBe(false)
    expect(findComponentInLayout({ components: 'bad' }, 'comp-1')).toBe(false)
    expect(findComponentInLayout({ components: [null, 1, 'x'] }, 'comp-1')).toBe(false)
  })
})

describe('canManageComment', () => {
  it('作者本人可管理', () => {
    expect(canManageComment({ creatorId: 7 }, 7, false)).toBe(true)
  })

  it('非作者且非管理员不可管理', () => {
    expect(canManageComment({ creatorId: 7 }, 8, false)).toBe(false)
  })

  it('管理员可管理他人评论', () => {
    expect(canManageComment({ creatorId: 7 }, 8, true)).toBe(true)
  })
})
