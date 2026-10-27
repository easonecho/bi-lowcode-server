-- 告警订阅: 规则 + 事件表
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case

-- 告警规则
CREATE TABLE `alert_rules` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(100) NOT NULL,
    `datasetId` INT NOT NULL,
    `field` VARCHAR(100) NULL,
    `aggregate` VARCHAR(20) NOT NULL DEFAULT 'count',
    `operator` VARCHAR(10) NOT NULL DEFAULT 'gt',
    `threshold` DOUBLE NOT NULL,
    `cron` VARCHAR(100) NOT NULL DEFAULT '0 * * * *',
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `webhookUrl` VARCHAR(500) NULL,
    `lastRunAt` DATETIME(3) NULL,
    `lastValue` DOUBLE NULL,
    `creatorId` INT NOT NULL,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `alert_rules_datasetId_idx`(`datasetId`),
    INDEX `alert_rules_tenantId_idx`(`tenantId`),
    INDEX `alert_rules_del_flag_idx`(`del_flag`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `alert_rules` ADD CONSTRAINT `alert_rules_datasetId_fkey` FOREIGN KEY (`datasetId`) REFERENCES `datasets`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `alert_rules` ADD CONSTRAINT `alert_rules_creatorId_fkey` FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`) ON UPDATE CASCADE;

-- 告警事件
CREATE TABLE `alert_events` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `ruleId` INT NOT NULL,
    `ruleName` VARCHAR(100) NOT NULL,
    `datasetId` INT NOT NULL,
    `value` DOUBLE NOT NULL,
    `threshold` DOUBLE NOT NULL,
    `message` VARCHAR(500) NOT NULL,
    `status` INT NOT NULL DEFAULT 0,
    `tenantId` INT NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `alert_events_ruleId_idx`(`ruleId`),
    INDEX `alert_events_tenantId_idx`(`tenantId`),
    INDEX `alert_events_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `alert_events` ADD CONSTRAINT `alert_events_ruleId_fkey` FOREIGN KEY (`ruleId`) REFERENCES `alert_rules`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
