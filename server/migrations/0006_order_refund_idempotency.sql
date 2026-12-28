PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`plan` text NOT NULL,
	`period` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`currency` text DEFAULT 'CNY' NOT NULL,
	`channel` text DEFAULT 'wechat' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`gateway_ref` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`paid_at` integer,
	`settled_at` integer,
	`sandbox_token_hash` text,
	`note` text DEFAULT '' NOT NULL,
	`refunded_at` integer,
	`client_request_id` text,
	CONSTRAINT "orders_period_check" CHECK("__new_orders"."period" IN ('month','year')),
	CONSTRAINT "orders_status_check" CHECK("__new_orders"."status" IN ('pending','paid','closed','expired','refunded'))
);
--> statement-breakpoint
INSERT INTO `__new_orders`("id", "user_id", "plan", "period", "amount_cents", "currency", "channel", "status", "gateway_ref", "created_at", "expires_at", "paid_at", "settled_at", "sandbox_token_hash", "note") SELECT "id", "user_id", "plan", "period", "amount_cents", "currency", "channel", "status", "gateway_ref", "created_at", "expires_at", "paid_at", "settled_at", "sandbox_token_hash", "note" FROM `orders`;--> statement-breakpoint
DROP TABLE `orders`;--> statement-breakpoint
ALTER TABLE `__new_orders` RENAME TO `orders`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_orders_user` ON `orders` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_orders_status` ON `orders` (`status`,`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_orders_user_client_req` ON `orders` (`user_id`,`client_request_id`) WHERE "orders"."client_request_id" IS NOT NULL;
