-- 定时报表订阅: 订阅配置 + 投递记录
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case

-- 报表订阅
CREATE TABLE `report_subscriptions` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(100) NOT NULL,
    `dashboardId` INT NOT NULL,
    `cron` VARCHAR(100) NOT NULL DEFAULT '0 9 * * *',
    `recipients` VARCHAR(500) NULL,
    `channel` VARCHAR(20) NOT NULL DEFAULT 'inbox',
    `webhookUrl` VARCHAR(500) NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `lastRunAt` DATETIME(3) NULL,
    `lastStatus` VARCHAR(20) NULL,
    `lastMessage` VARCHAR(500) NULL,
    `creatorId` INT NOT NULL,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `report_subscriptions_dashboardId_idx`(`dashboardId`),
    INDEX `report_subscriptions_tenantId_idx`(`tenantId`),
    INDEX `report_subscriptions_del_flag_idx`(`del_flag`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `report_subscriptions` ADD CONSTRAINT `report_subscriptions_dashboardId_fkey` FOREIGN KEY (`dashboardId`) REFERENCES `dashboards`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `report_subscriptions` ADD CONSTRAINT `report_subscriptions_creatorId_fkey` FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`) ON UPDATE CASCADE;

-- 报表投递记录
CREATE TABLE `report_deliveries` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `subscriptionId` INT NOT NULL,
    `dashboardId` INT NOT NULL,
    `dashboardName` VARCHAR(100) NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `content` JSON NOT NULL,
    `recipients` VARCHAR(500) NOT NULL DEFAULT '',
    `channel` VARCHAR(20) NOT NULL DEFAULT 'inbox',
    `status` VARCHAR(20) NOT NULL DEFAULT 'success',
    `message` VARCHAR(500) NULL,
    `readFlag` INT NOT NULL DEFAULT 0,
    `tenantId` INT NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `report_deliveries_subscriptionId_idx`(`subscriptionId`),
    INDEX `report_deliveries_dashboardId_idx`(`dashboardId`),
    INDEX `report_deliveries_tenantId_idx`(`tenantId`),
    INDEX `report_deliveries_readFlag_idx`(`readFlag`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `report_deliveries` ADD CONSTRAINT `report_deliveries_subscriptionId_fkey` FOREIGN KEY (`subscriptionId`) REFERENCES `report_subscriptions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
