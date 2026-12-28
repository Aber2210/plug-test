-- 0002：ai_sessions 主键修复（03 报告遗留 #1，P1）
-- 背景：v1 语义为会话 id「用户内唯一」；v5 初版误用全局单列 id 主键——跨用户相同会话 id
-- 时第二用户 PUT 报 SQLITE_CONSTRAINT 500（若被 upsert 覆盖则更会串号）。
-- 变更：ai_sessions 主键改 (user_id, id)；ai_messages 增加 user_id 列，主键扩为
-- (user_id, session_id, idx)，外键改复合 (user_id, session_id) → ai_sessions(user_id, id)
-- （SQLite 要求外键目标列含主键/唯一约束，id 不再全局唯一后单列外键不成立）。
-- 执行环境约束：启动迁移器（drizzle-orm migrator）把本文件整体包在 BEGIN…COMMIT 事务内逐语句执行，
-- 事务内 PRAGMA foreign_keys 是空操作，因此不能走「关外键再重建」的老套路；
-- 本脚本用「备份子表 → 拷父表 → 删旧表 → 改名 → 重建子表回填」顺序，全程外键开启亦安全：
--   1) 先把旧 ai_messages 行备份到无外键的 __bak_ai_messages（此时旧 ai_sessions 仍在）；
--   2) 再删旧 ai_messages（子表，删除无级联风险）与旧 ai_sessions（其子表已清，无级联风险）；
--   3) 新 ai_sessions 改名就位后重建 ai_messages，按旧表 JOIN 新父表回填 user_id（旧数据
--      id 全局唯一，JOIN 恰好一一对应，不丢行不串行）。
CREATE TABLE `__new_ai_sessions` (
	`id` text NOT NULL,
	`user_id` text NOT NULL,
	`title` text DEFAULT '新对话' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_ai_sessions`("id", "user_id", "title", "created_at", "updated_at") SELECT "id", "user_id", "title", "created_at", "updated_at" FROM `ai_sessions`;
--> statement-breakpoint
CREATE TABLE `__bak_ai_messages` (
	`session_id` text NOT NULL,
	`idx` integer NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO `__bak_ai_messages`("session_id", "idx", "role", "content", "at") SELECT "session_id", "idx", "role", "content", "at" FROM `ai_messages`;
--> statement-breakpoint
DROP TABLE `ai_messages`;
--> statement-breakpoint
DROP TABLE `ai_sessions`;
--> statement-breakpoint
ALTER TABLE `__new_ai_sessions` RENAME TO `ai_sessions`;
--> statement-breakpoint
CREATE INDEX `idx_ai_sessions_user` ON `ai_sessions` (`user_id`,`updated_at`);
--> statement-breakpoint
CREATE TABLE `ai_messages` (
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`idx` integer NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `session_id`, `idx`),
	FOREIGN KEY (`user_id`,`session_id`) REFERENCES `ai_sessions`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `ai_messages`("user_id", "session_id", "idx", "role", "content", "at")
	SELECT s."user_id", m."session_id", m."idx", m."role", m."content", m."at"
	FROM `__bak_ai_messages` m JOIN `ai_sessions` s ON s.`id` = m.`session_id`;
--> statement-breakpoint
DROP TABLE `__bak_ai_messages`;
