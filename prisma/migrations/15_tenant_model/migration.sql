-- 多租户完整化: 新增租户实体, 默认租户初始化, 用户名/角色名/角色编码改为租户内唯一

-- CreateTable
CREATE TABLE `tenants` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(50) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `status` INTEGER NOT NULL DEFAULT 1,
    `contact` VARCHAR(100) NULL,
    `expired_at` DATETIME(3) NULL,
    `max_users` INTEGER NULL,
    `remark` VARCHAR(200) NULL,
    `createBy` VARCHAR(50) NULL,
    `updateBy` VARCHAR(50) NULL,
    `del_flag` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `tenants_code_key`(`code`),
    INDEX `tenants_status_del_flag_idx`(`status`, `del_flag`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 初始化默认租户, 保证存量数据 tenantId=1 仍然有效
INSERT INTO `tenants`
    (`id`, `code`, `name`, `status`, `remark`, `createBy`, `del_flag`, `created_at`, `updated_at`)
VALUES
    (1, 'default', '默认租户', 1, '系统初始化默认租户', 'system', false, NOW(3), NOW(3));

-- 用户名: 全局唯一 -> 租户内唯一 (软删除记录占用独立槽位)
ALTER TABLE `users`
    DROP INDEX `users_username_key`,
    ADD UNIQUE INDEX `users_tenantId_username_del_flag_key`(`tenantId`, `username`, `del_flag`);

-- 角色名称/编码: 全局唯一 -> 租户内唯一
ALTER TABLE `roles`
    DROP INDEX `roles_name_key`,
    DROP INDEX `roles_code_key`,
    ADD UNIQUE INDEX `roles_tenantId_name_del_flag_key`(`tenantId`, `name`, `del_flag`),
    ADD UNIQUE INDEX `roles_tenantId_code_del_flag_key`(`tenantId`, `code`, `del_flag`);
