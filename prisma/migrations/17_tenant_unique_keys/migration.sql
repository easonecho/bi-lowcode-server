-- 多租户完整化: 字典/系统配置/岗位全局唯一键改为租户内唯一

-- 字典: type 全局唯一 -> 租户内唯一
ALTER TABLE `dicts`
    ADD COLUMN `tenantId` INTEGER NOT NULL DEFAULT 1,
    DROP INDEX `dicts_type_key`,
    ADD UNIQUE INDEX `dicts_tenantId_type_key`(`tenantId`, `type`),
    ADD INDEX `dicts_tenantId_idx`(`tenantId`);

-- 系统配置: configKey 全局唯一 -> 租户内唯一
ALTER TABLE `system_configs`
    DROP INDEX `system_configs_configKey_key`,
    ADD UNIQUE INDEX `system_configs_tenantId_configKey_key`(`tenantId`, `configKey`);

-- 岗位: code 全局唯一 -> 租户内唯一
ALTER TABLE `positions`
    DROP INDEX `positions_code_key`,
    ADD UNIQUE INDEX `positions_tenantId_code_key`(`tenantId`, `code`);
