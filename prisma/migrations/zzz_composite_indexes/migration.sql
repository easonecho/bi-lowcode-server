-- ============================================================================
-- 高频列表查询复合索引 (报告 2.3 / ROI #9)
-- 现有单列索引保留，新增 [tenantId, deleted] / [tenantId, createdAt] 等组合，
-- 让「租户 + 未删除 + 时间排序」一次索引完成过滤与排序，避免 filesort。
-- ============================================================================

-- 用户 / 角色 / 部门
CREATE INDEX `users_tenantId_del_flag_idx` ON `users`(`tenantId`, `del_flag`);
CREATE INDEX `users_tenantId_created_at_idx` ON `users`(`tenantId`, `created_at`);
CREATE INDEX `roles_tenantId_del_flag_idx` ON `roles`(`tenantId`, `del_flag`);
CREATE INDEX `departments_tenantId_parentId_idx` ON `departments`(`tenantId`, `parentId`);

-- 数据源 / 数据集
CREATE INDEX `datasources_tenantId_del_flag_idx` ON `datasources`(`tenantId`, `del_flag`);
CREATE INDEX `datasources_tenantId_created_at_idx` ON `datasources`(`tenantId`, `created_at`);
CREATE INDEX `datasets_tenantId_del_flag_idx` ON `datasets`(`tenantId`, `del_flag`);
CREATE INDEX `datasets_tenantId_created_at_idx` ON `datasets`(`tenantId`, `created_at`);

-- 行/列权限: 按数据集取启用规则
CREATE INDEX `row_permissions_datasetId_enabled_idx` ON `row_permissions`(`datasetId`, `enabled`);
CREATE INDEX `column_permissions_datasetId_enabled_idx` ON `column_permissions`(`datasetId`, `enabled`);

-- 看板 / 版本 / 图表
CREATE INDEX `dashboards_tenantId_del_flag_idx` ON `dashboards`(`tenantId`, `del_flag`);
CREATE INDEX `dashboards_tenantId_created_at_idx` ON `dashboards`(`tenantId`, `created_at`);
CREATE INDEX `dashboard_versions_tenantId_dashboardId_idx` ON `dashboard_versions`(`tenantId`, `dashboardId`);
CREATE INDEX `charts_datasetId_created_at_idx` ON `charts`(`datasetId`, `created_at`);
CREATE INDEX `charts_tenantId_del_flag_idx` ON `charts`(`tenantId`, `del_flag`);

-- 操作日志: 租户内按时间分页 / 按模块筛选
CREATE INDEX `operation_logs_tenantId_created_at_idx` ON `operation_logs`(`tenantId`, `created_at`);
CREATE INDEX `operation_logs_tenantId_module_idx` ON `operation_logs`(`tenantId`, `module`);

-- 菜单 / 模板
CREATE INDEX `menus_tenantId_parentId_idx` ON `menus`(`tenantId`, `parentId`);
CREATE INDEX `dashboard_templates_tenantId_del_flag_idx` ON `dashboard_templates`(`tenantId`, `del_flag`);
CREATE INDEX `dashboard_templates_isSystem_isPublic_idx` ON `dashboard_templates`(`isSystem`, `isPublic`);

-- 素材: 租户 + 未删除 + 分类
CREATE INDEX `materials_tenantId_del_flag_type_idx` ON `materials`(`tenantId`, `del_flag`, `type`);

-- 告警 / 报表投递
CREATE INDEX `alert_rules_tenantId_enabled_idx` ON `alert_rules`(`tenantId`, `enabled`);
CREATE INDEX `alert_events_tenantId_status_created_at_idx` ON `alert_events`(`tenantId`, `status`, `created_at`);
CREATE INDEX `report_subscriptions_tenantId_enabled_idx` ON `report_subscriptions`(`tenantId`, `enabled`);
CREATE INDEX `report_deliveries_tenantId_readFlag_created_at_idx` ON `report_deliveries`(`tenantId`, `readFlag`, `created_at`);
