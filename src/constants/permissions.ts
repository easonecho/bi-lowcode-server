/**
 * 系统管理权限码常量
 * - 与前端路由 meta.permissions / v-permission 保持一致
 * - 统一格式 `module:action`, 超管仍由 `*` 或角色编码 ADMIN 放行
 */
export const PERMISSIONS = {
  USER_LIST: 'system:user:list',
  USER_ADD: 'system:user:add',
  USER_EDIT: 'system:user:edit',
  USER_REMOVE: 'system:user:remove',

  ROLE_LIST: 'system:role:list',
  ROLE_ADD: 'system:role:add',
  ROLE_EDIT: 'system:role:edit',
  ROLE_REMOVE: 'system:role:remove',
  ROLE_MENU: 'system:role:menu',

  MENU_LIST: 'system:menu:list',
  MENU_ADD: 'system:menu:add',
  MENU_EDIT: 'system:menu:edit',
  MENU_REMOVE: 'system:menu:remove',

  DEPT_LIST: 'system:dept:list',
  DEPT_ADD: 'system:dept:add',
  DEPT_EDIT: 'system:dept:edit',
  DEPT_REMOVE: 'system:dept:remove',

  DICT_ADD: 'system:dict:add',
  DICT_EDIT: 'system:dict:edit',
  DICT_REMOVE: 'system:dict:remove',

  CONFIG_VIEW: 'system:config:view',
  CONFIG_ADD: 'system:config:add',
  CONFIG_EDIT: 'system:config:edit',
  CONFIG_REMOVE: 'system:config:remove',

  POSITION_VIEW: 'system:position:view',
  POSITION_ADD: 'system:position:add',
  POSITION_EDIT: 'system:position:edit',
  POSITION_REMOVE: 'system:position:remove',

  TASK_VIEW: 'system:task:view',
  TASK_ADD: 'system:task:add',
  TASK_EDIT: 'system:task:edit',
  TASK_REMOVE: 'system:task:remove',
  TASK_RUN: 'system:task:run',

  MONITOR_VIEW: 'system:monitor:view',
  MONITOR_KICK: 'monitor:kick',

  LOG_LIST: 'system:log:list',
  LOG_REMOVE: 'system:log:remove',
  LOG_CLEAN: 'system:log:clean',
} as const

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS]
