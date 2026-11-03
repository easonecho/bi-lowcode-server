-- ============================================================================
-- 迁移: 对齐 Prisma schema 的外键行为与 updated_at 默认值
-- 背景: 早期迁移使用 ON DELETE CASCADE / updated_at ON UPDATE CURRENT_TIMESTAMP，
--       与 schema.prisma 的默认行为不一致；本迁移在全新库与既有库上都可执行。
-- 目录名以 zz 开头，确保在 Prisma 的字典序排序中最后执行。
-- ============================================================================

-- 数据集的数据源外键: schema 为可选关系 -> ON DELETE SET NULL
ALTER TABLE `datasets` DROP FOREIGN KEY `datasets_datasourceId_fkey`;
ALTER TABLE `datasets` ADD CONSTRAINT `datasets_datasourceId_fkey`
  FOREIGN KEY (`datasourceId`) REFERENCES `datasources`(`id`)
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 以下创建者外键: schema 为必填关系 -> ON DELETE RESTRICT
ALTER TABLE `dashboard_versions` DROP FOREIGN KEY `dashboard_versions_creatorId_fkey`;
ALTER TABLE `dashboard_versions` ADD CONSTRAINT `dashboard_versions_creatorId_fkey`
  FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `alert_rules` DROP FOREIGN KEY `alert_rules_creatorId_fkey`;
ALTER TABLE `alert_rules` ADD CONSTRAINT `alert_rules_creatorId_fkey`
  FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `report_subscriptions` DROP FOREIGN KEY `report_subscriptions_creatorId_fkey`;
ALTER TABLE `report_subscriptions` ADD CONSTRAINT `report_subscriptions_creatorId_fkey`
  FOREIGN KEY (`creatorId`) REFERENCES `users`(`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- updated_at 由 Prisma @updatedAt 维护，数据库不再设置 ON UPDATE 默认值
ALTER TABLE `alert_rules` ALTER COLUMN `updated_at` DROP DEFAULT;
ALTER TABLE `column_permissions` ALTER COLUMN `updated_at` DROP DEFAULT;
ALTER TABLE `dashboard_versions` ALTER COLUMN `updated_at` DROP DEFAULT;
ALTER TABLE `report_subscriptions` ALTER COLUMN `updated_at` DROP DEFAULT;
ALTER TABLE `row_permissions` ALTER COLUMN `updated_at` DROP DEFAULT;
