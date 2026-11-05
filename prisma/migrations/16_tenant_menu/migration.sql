-- 多租户第二阶段: 平台租户新增「租户管理」菜单与按钮权限, 并授权给 ADMIN
-- 新租户创建时会复制平台菜单树, 因此后续开通的租户同样可见

INSERT IGNORE INTO `menus`
    (`id`, `name`, `parentId`, `orderNum`, `path`, `component`, `query`, `isFrame`, `isCache`,
     `menuType`, `visible`, `status`, `perms`, `icon`, `tenantId`, `createBy`, `updateBy`,
     `del_flag`, `created_at`, `updated_at`)
VALUES
    (108, '租户管理', 0, 17, '/system/tenants', 'system/tenants', NULL, false, true,
     'C', true, 1, 'system:tenant:list', 'OfficeBuilding', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1081, '租户查询', 108, 1, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:tenant:view', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1082, '租户新增', 108, 2, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:tenant:add', '#', 1, 'system', 'system', false, NOW(3), NOW(3)),
    (1083, '租户编辑', 108, 3, NULL, NULL, NULL, false, true,
     'F', true, 1, 'system:tenant:edit', '#', 1, 'system', 'system', false, NOW(3), NOW(3));

-- 仅平台租户的 ADMIN 角色自动获得授权; 其他角色按需由管理员分配
INSERT IGNORE INTO `role_menus` (`roleId`, `menuId`, `created_at`)
SELECT r.id, m.id, NOW(3)
FROM `roles` r
JOIN `menus` m ON m.id IN (108, 1081, 1082, 1083)
WHERE r.tenantId = 1 AND r.code = 'ADMIN' AND r.del_flag = false;
