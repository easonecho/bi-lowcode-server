-- 看板版本管理: 版本快照表
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case

CREATE TABLE `dashboard_versions` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `dashboardId` INT NOT NULL,
    `versionNo` INT NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `remark` VARCHAR(500) NULL,
    `snapshot` JSON NOT NULL,
    `creatorId` INT NOT NULL,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `dashboard_versions_dashboardId_versionNo_key`(`dashboardId`, `versionNo`),
    INDEX `dashboard_versions_dashboardId_idx`(`dashboardId`),
    INDEX `dashboard_versions_creatorId_idx`(`creatorId`),
    INDEX `dashboard_versions_tenantId_idx`(`tenantId`),
    INDEX `dashboard_versions_del_flag_idx`(`del_flag`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `dashboard_versions` ADD CONSTRAINT `dashboard_versions_dashboardId_fkey` FOREIGN KEY (`dashboardId`) REFERENCES `dashboards`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `dashboard_versions` ADD CONSTRAINT `dashboard_versions_creatorId_fkey` FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`) ON UPDATE CASCADE;
