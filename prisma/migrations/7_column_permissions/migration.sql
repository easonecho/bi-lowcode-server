-- 列级数据权限 (字段隐藏) 规则表
-- 注意: Prisma 模型列名为驼峰, 仅 del_flag/created_at/updated_at 映射 snake_case
CREATE TABLE `column_permissions` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `datasetId` INT NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `subjectType` VARCHAR(20) NOT NULL DEFAULT 'all',
    `subjectId` INT NULL,
    `fields` JSON NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `priority` INT NOT NULL DEFAULT 0,
    `tenantId` INT NOT NULL DEFAULT 1,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    INDEX `column_permissions_datasetId_idx`(`datasetId`),
    INDEX `column_permissions_tenantId_idx`(`tenantId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `column_permissions` ADD CONSTRAINT `column_permissions_datasetId_fkey` FOREIGN KEY (`datasetId`) REFERENCES `datasets`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
