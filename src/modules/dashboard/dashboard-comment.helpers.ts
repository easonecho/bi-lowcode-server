/**
 * ============================================================================
 * 看板评论 - 纯函数辅助 (便于单测, 不依赖数据库)
 * ============================================================================
 */

/**
 * 判断组件 ID 是否存在于看板 layout 中
 * - layout 为编辑器持久化结构: { version, canvas, components[], guides[] }
 * - 数据异常 (null / 非对象 / components 非数组) 时返回 false
 */
export function findComponentInLayout(layout: unknown, componentId: string): boolean {
  if (!layout || typeof layout !== 'object') return false
  const components = (layout as { components?: unknown }).components
  if (!Array.isArray(components)) return false
  return components.some(
    (item) => !!item && typeof item === 'object' && (item as { id?: unknown }).id === componentId,
  )
}

/**
 * 评论管理权限: 作者本人或管理员可编辑/删除
 */
export function canManageComment(
  comment: { creatorId: number },
  userId: number,
  isAdmin: boolean,
): boolean {
  return isAdmin || comment.creatorId === userId
}
