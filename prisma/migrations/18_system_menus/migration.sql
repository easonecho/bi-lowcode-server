-- 补齐系统配置 / 岗位管理 / 定时任务 / 系统监控 四组菜单与按钮权限, 并授权给平台 ADMIN
-- 前端路由守卫依赖这些权限码, 缺失时即使是超管也会被拦截到 /403

INSERT IGNORE INTO `menus`
    (`id`, `name`, `parentId`, `orderNum`, `path`, `component`, `query`, `isFrame`, `isCache`,
     `menuType`, `visible`, `status`, `perms`, `icon`, `tenantId`, `createBy`, `updateBy`,
     `del_flag`, `created_at`, `updated_at`)
VALUES
    (109, '系统配置', 0, 18, '/system/configs', 'system/configs', NULL, false, true,
     'C', true, 1, 'system:config:view', 'Setting', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1091, '配置新增', 109, 1, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:config:add', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1092, '配置修改', 109, 2, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:config:edit', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1093, '配置删除', 109, 3, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:config:remove', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (110, '岗位管理', 0, 19, '/system/positions', 'system/positions', NULL, false, true,
     'C', true, 1, 'system:position:view', 'Postcard', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1101, '岗位新增', 110, 1, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:position:add', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1102, '岗位修改', 110, 2, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:position:edit', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1103, '岗位删除', 110, 3, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:position:remove', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (111, '定时任务', 0, 22, '/system/scheduled-tasks', 'system/scheduled-tasks', NULL, false, true,
     'C', true, 1, 'system:task:view', 'Timer', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1111, '任务新增', 111, 1, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:task:add', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1112, '任务修改', 111, 2, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:task:edit', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1113, '任务删除', 111, 3, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:task:remove', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1114, '任务执行', 111, 4, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:task:run', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (112, '系统监控', 0, 23, '/system/monitor', 'system/monitor', NULL, false, true,
     'C', true, 1, 'system:monitor:view', 'Cpu', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1121, '监控查看', 112, 1, NULL, NULL, NULL, false, true,
     'F', true, 1, 'monitor:view', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1122, '强制踢出', 112, 2, NULL, NULL, NULL, false, true,
     'F', true, 1, 'monitor:kick', '#', 1, 'system', 'system', false, NOW(3), NOW(3));

-- 仅平台租户的 ADMIN 角色自动获得授权; 其他角色按需由管理员在角色管理中勾选
INSERT IGNORE INTO `role_menus` (`roleId`, `menuId`, `created_at`)
SELECT r.id, m.id, NOW(3)
FROM `roles` r
JOIN `menus` m ON m.id IN (
    109, 1091, 1092, 1093,
    110, 1101, 1102, 1103,
    111, 1111, 1112, 1113, 1114,
    112, 1121, 1122
)
WHERE r.tenantId = 1 AND r.code = 'ADMIN' AND r.del_flag = false;
