-- 使用分析: 看板打开事件表 + 「使用分析」菜单
-- 说明: DB 列名遵循驼峰约定, 仅 del_flag/created_at/updated_at 为 snake_case

CREATE TABLE `usage_events` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `tenantId` INT NOT NULL DEFAULT 1,
    `dashboardId` INT NULL,
    `dashboardName` VARCHAR(100) NOT NULL,
    `userId` INT NULL,
    `username` VARCHAR(50) NULL,
    `source` VARCHAR(20) NOT NULL DEFAULT 'web',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `usage_events_tenantId_created_at_idx`(`tenantId`, `created_at`),
    INDEX `usage_events_dashboardId_idx`(`dashboardId`),
    INDEX `usage_events_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 菜单: 使用分析 (id=107, 管理员默认可见)
INSERT INTO `menus` (
    `id`, `name`, `parentId`, `orderNum`, `path`, `component`, `menuType`, `icon`, `perms`,
    `visible`, `isCache`, `isFrame`, `status`, `tenantId`, `createBy`, `del_flag`, `created_at`, `updated_at`
) VALUES (
    107, '使用分析', 0, 16, '/system/usage', 'system/usage', 'C', 'TrendCharts', 'system:usage:view',
    TRUE, TRUE, FALSE, 1, 1, 'system', FALSE, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
)
ON DUPLICATE KEY UPDATE
    `name` = VALUES(`name`),
    `path` = VALUES(`path`),
    `component` = VALUES(`component`),
    `perms` = VALUES(`perms`),
    `icon` = VALUES(`icon`),
    `visible` = TRUE,
    `status` = 1,
    `del_flag` = FALSE,
    `updated_at` = CURRENT_TIMESTAMP(3);

INSERT IGNORE INTO `role_menus` (`roleId`, `menuId`, `created_at`)
SELECT `id`, 107, CURRENT_TIMESTAMP(3) FROM `roles` WHERE `id` = 1 AND `del_flag` = FALSE;
