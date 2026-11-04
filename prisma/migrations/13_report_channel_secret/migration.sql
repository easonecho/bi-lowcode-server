-- ============================================================================
-- 迁移: 报表订阅多通道投递
--   report_subscriptions.webhookSecret: 钉钉机器人加签密钥（可选）
--   邮件通道的 SMTP 配置来自环境变量，不落库
-- 适配 MySQL 8.0+（未 @map 的字段为驼峰列名）
-- ============================================================================
ALTER TABLE `report_subscriptions`
  ADD COLUMN `webhookSecret` VARCHAR(255) NULL COMMENT '钉钉机器人加签密钥（可选）' AFTER `webhookUrl`;
