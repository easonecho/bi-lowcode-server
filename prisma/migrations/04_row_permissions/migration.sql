-- 行级数据权限规则表
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case
CREATE TABLE `row_permissions` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `datasetId` INT NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `subjectType` VARCHAR(20) NOT NULL DEFAULT 'all',
    `subjectId` INT NULL,
    `conditions` JSON NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `priority` INT NOT NULL DEFAULT 0,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `row_permissions_datasetId_idx`(`datasetId`),
    INDEX `row_permissions_tenantId_idx`(`tenantId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `row_permissions` ADD CONSTRAINT `row_permissions_datasetId_fkey` FOREIGN KEY (`datasetId`) REFERENCES `datasets`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
