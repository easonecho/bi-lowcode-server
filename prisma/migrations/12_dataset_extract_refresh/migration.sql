-- ============================================================================
-- 迁移: 抽取模式定时刷新
--   dataset_extracts 增加 refreshEnabled / refreshCron / lastAutoRunAt
--   调度器按 cron 自动重新物化快照, 避免源库数据更新后快照长期不刷新
-- 适配 MySQL 8.0+ (与 Prisma schema 列名保持一致: 未 @map 的字段为驼峰列名)
-- ============================================================================
ALTER TABLE `dataset_extracts`
  ADD COLUMN `refreshEnabled` BOOLEAN NOT NULL DEFAULT false COMMENT '是否启用定时刷新',
  ADD COLUMN `refreshCron` VARCHAR(50) NULL COMMENT '定时刷新 cron (标准 5 段)',
  ADD COLUMN `lastAutoRunAt` DATETIME(3) NULL COMMENT '最近一次自动刷新时间';
