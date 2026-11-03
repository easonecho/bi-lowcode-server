-- ============================================================================
-- 迁移: 抽取模式（历史迁移 6）
--   注意: `dataset_extracts` 已并入 0_init。
--   原因: Prisma 按目录名字典序执行迁移，`12_dataset_extract_refresh` 会排在
--   `6_dataset_extract` 之前；若该表不在 0_init 中，全新环境部署会在 12 处
--   因「表不存在」中断。为兼容既有环境的迁移记录，不重命名历史目录，
--   只把本迁移改为幂等建表（外键已由 0_init 创建，这里不再重复添加）。
-- ============================================================================
CREATE TABLE IF NOT EXISTS `dataset_extracts` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `datasetId` INT NOT NULL,
  `columns` JSON NOT NULL COMMENT '原始列名数组',
  `rows` JSON NOT NULL COMMENT '抽取的数据行 (对象数组)',
  `rowCount` INT NOT NULL DEFAULT 0,
  `lastExtractAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '最近一次抽取时间',
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `dataset_extracts_datasetId_key`(`datasetId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci COMMENT='数据集抽取快照';
