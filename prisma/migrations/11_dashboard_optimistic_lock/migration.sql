-- 看板乐观锁：保存时携带旧版本号，后端 version 不匹配则判定为并发冲突
ALTER TABLE `dashboards` ADD COLUMN `version` INT NOT NULL DEFAULT 1;
