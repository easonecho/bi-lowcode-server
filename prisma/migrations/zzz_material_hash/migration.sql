-- ============================================================================
-- 素材 SHA-256 去重 (报告 2.2(c))
-- 同租户重复上传的文件复用同一物理文件, 只新增素材记录, 避免磁盘重复占用。
-- ============================================================================

ALTER TABLE `materials` ADD COLUMN `hash` VARCHAR(64) NULL;
CREATE INDEX `materials_tenantId_hash_idx` ON `materials`(`tenantId`, `hash`);
