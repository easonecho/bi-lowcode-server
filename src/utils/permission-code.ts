/**
 * 权限码合并工具
 * - 合并角色 permissions 与菜单 perms 两个来源
 * - 支持逗号分隔、去空、去重; 任一来源含 '*' 时直接返回通配符
 */
type PermissionInput = string | string[] | (string | null | undefined)[] | null | undefined

export function mergePermissionCodes(inputs: PermissionInput[]): string[] {
  const codes = new Set<string>()

  for (const input of inputs) {
    if (!input) continue
    const values = Array.isArray(input) ? input : [input]
    for (const value of values) {
      if (!value) continue
      for (const part of String(value).split(',')) {
        const code = part.trim()
        if (!code) continue
        if (code === '*') return ['*']
        codes.add(code)
      }
    }
  }

  return [...codes]
}
