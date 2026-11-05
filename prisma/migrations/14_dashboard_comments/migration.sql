-- 看板协作评论/注解: 支持针对整个看板或画布中的单个组件发表评论
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case

CREATE TABLE `dashboard_comments` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `dashboardId` INT NOT NULL,
    `componentId` VARCHAR(100) NULL,
    `content` TEXT NOT NULL,
    `resolved` BOOLEAN NOT NULL DEFAULT false,
    `creatorId` INT NOT NULL,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `dashboard_comments_dashboardId_idx`(`dashboardId`),
    INDEX `dashboard_comments_creatorId_idx`(`creatorId`),
    INDEX `dashboard_comments_tenantId_idx`(`tenantId`),
    INDEX `dashboard_comments_dashboardId_del_flag_idx`(`dashboardId`, `del_flag`),
    INDEX `dashboard_comments_dashboardId_componentId_idx`(`dashboardId`, `componentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `dashboard_comments` ADD CONSTRAINT `dashboard_comments_dashboardId_fkey` FOREIGN KEY (`dashboardId`) REFERENCES `dashboards`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `dashboard_comments` ADD CONSTRAINT `dashboard_comments_creatorId_fkey` FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`) ON UPDATE CASCADE;
