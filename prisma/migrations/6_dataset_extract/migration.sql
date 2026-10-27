-- ============================================================================
-- 迁移: 抽取模式
--   新增 dataset_extracts 表 (SQL 数据集结果物化快照, 与 datasets 1:1)
--   执行数据集的 execute 时优先读快照, 降低对源库的实时压力
-- 适配 MySQL 8.0+ (与 Prisma schema 中列名保持一致: 未 @map 的字段为驼峰列名)
-- ============================================================================
CREATE TABLE `dataset_extracts` (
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

ALTER TABLE `dataset_extracts`
  ADD CONSTRAINT `dataset_extracts_datasetId_fkey`
  FOREIGN KEY (`datasetId`) REFERENCES `datasets`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;
