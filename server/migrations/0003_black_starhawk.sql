-- 0003：AI 配置完整化（API 中转框架形态）三表。
-- ai_channels：多协议上游通道（openai/anthropic/gemini）——api_key 只写不回显；models_json 为
--   fetch-models 归一化结果 [{id,label?}]；priority 升序 = 路由优先级；enabled=false 即时剔除。
-- ai_prompts：服务端提示词库（admin CRUD + 用户侧只读 enabled 列表；扩展端消费留待下波）。
-- ai_usage_log：AI 代理请求流水（每代理请求一行，status ok/error；沙箱 canned 应答不落行；
--   user_id 不设外键同 orders 语义——注销后保留对账，channel_id 空串 = 旧 env 上游）。
-- 运营配置表（ai_channels/ai_prompts）不随模式销毁清空（保留 app_config 同口径）。
CREATE TABLE `ai_channels` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`protocol` text DEFAULT 'openai' NOT NULL,
	`base_url` text DEFAULT '' NOT NULL,
	`api_key` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`priority` integer DEFAULT 100 NOT NULL,
	`models_json` text DEFAULT '[]' NOT NULL,
	`last_fetch_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "ai_channels_protocol_check" CHECK("ai_channels"."protocol" IN ('openai','anthropic','gemini'))
);
--> statement-breakpoint
CREATE INDEX `idx_ai_channels_enabled` ON `ai_channels` (`enabled`,`priority`);--> statement-breakpoint
CREATE TABLE `ai_prompts` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ai_usage_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`channel_id` text DEFAULT '' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`at` integer NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	CONSTRAINT "ai_usage_log_status_check" CHECK("ai_usage_log"."status" IN ('ok','error'))
);
--> statement-breakpoint
CREATE INDEX `idx_ai_usage_log_at` ON `ai_usage_log` (`at`);--> statement-breakpoint
CREATE INDEX `idx_ai_usage_log_user` ON `ai_usage_log` (`user_id`,`at`);