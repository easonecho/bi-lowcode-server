import { describe, expect, it } from 'vitest'
import { mergePermissionCodes } from '../src/utils/permission-code'

describe('mergePermissionCodes', () => {
  it('合并角色权限与菜单权限并去重', () => {
    expect(
      mergePermissionCodes([
        ['system:user:add', 'system:user:edit'],
        'system:user:list,system:user:add',
      ]),
    ).toEqual(['system:user:add', 'system:user:edit', 'system:user:list'])
  })

  it('忽略空值与空白项', () => {
    expect(mergePermissionCodes([null, undefined, '', [], ['  ', 'dataset:view']])).toEqual([
      'dataset:view',
    ])
  })

  it('任一来来源包含通配符时直接返回 *', () => {
    expect(mergePermissionCodes([['system:user:list'], '*'])).toEqual(['*'])
  })

  it('无输入时返回空数组', () => {
    expect(mergePermissionCodes([])).toEqual([])
  })
})
