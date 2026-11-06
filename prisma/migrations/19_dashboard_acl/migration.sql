-- 看板访问控制 (RBAC): 存在记录时仅创建者/管理员/命中用户或角色可访问
-- 无记录时保持原行为 (租户 + 数据范围), 向后兼容
CREATE TABLE `dashboard_acl` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `dashboardId` INTEGER NOT NULL,
    `subjectType` VARCHAR(10) NOT NULL,
    `subjectId` INTEGER NOT NULL,
    `permission` VARCHAR(10) NOT NULL DEFAULT 'view',
    `tenantId` INTEGER NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `dashboard_acl_dashboardId_idx`(`dashboardId`),
    INDEX `dashboard_acl_subjectId_idx`(`subjectId`),
    UNIQUE INDEX `dashboard_acl_dashboardId_subjectType_subjectId_key`(`dashboardId`, `subjectType`, `subjectId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `dashboard_acl` ADD CONSTRAINT `dashboard_acl_dashboardId_fkey` FOREIGN KEY (`dashboardId`) REFERENCES `dashboards`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
