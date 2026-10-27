-- ============================================================================
-- 迁移: 数据集支持文件上传 (Excel/CSV) 
--   1. datasets 增加 type 字段 (sql=SQL查询 / file=文件上传)
--   2. datasets.datasourceId 改为可空 (文件数据集无数据源)
--   3. 新增 dataset_data 表 (文件数据集的数据快照, 与 datasets 1:1)
-- 适配 MySQL 8.0+ (与 Prisma schema 中列名保持一致: 未 @map 的字段为驼峰列名)
-- ============================================================================
ALTER TABLE `datasets`
  ADD COLUMN `type` VARCHAR(20) NOT NULL DEFAULT 'sql' COMMENT '类型: sql=SQL查询, file=文件上传';

ALTER TABLE `datasets`
  MODIFY COLUMN `datasourceId` INT NULL COMMENT '关联数据源 (file 类型数据集为 null)';

CREATE TABLE `dataset_data` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `datasetId` INT NOT NULL,
  `columns` JSON NOT NULL COMMENT '列定义 [{ name, type }]',
  `rows` JSON NOT NULL COMMENT '数据行 (对象数组)',
  `rowCount` INT NOT NULL DEFAULT 0,
  `fileName` VARCHAR(255) NULL,
  `fileSize` INT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `dataset_data_datasetId_key`(`datasetId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci COMMENT='文件数据集的数据快照';

ALTER TABLE `dataset_data`
  ADD CONSTRAINT `dataset_data_datasetId_fkey`
  FOREIGN KEY (`datasetId`) REFERENCES `datasets`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;
