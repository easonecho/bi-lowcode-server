-- 令牌版本: 用户被禁用/删除/改密/改角色时自增, 使已签发的 access token 立即失效
ALTER TABLE `users` ADD COLUMN `token_version` INTEGER NOT NULL DEFAULT 0;
