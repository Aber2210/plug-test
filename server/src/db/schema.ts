import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * 业务表（02 §5 DDL 逐条对齐）。
 * better-auth 托管表（user/session/account/verification）由官方 CLI 生成，
 * 见 ./auth-schema.ts（`npm run auth:gen`），此处 re-export 供 drizzle-kit 单一来源使用。
 */
import { user } from "./auth-schema.js";

export * from "./auth-schema.js";

/** 订阅（S1 仅 free 档读取；订单结算在 S2） */
export const subscriptions = sqliteTable("subscriptions", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  plan: text("plan").notNull().default("free"),
  periodEnd: integer("period_end").notNull().default(0),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * 订单（S2 消费；S1 仅建表）。
 * 偏差说明（对 02 §5 DDL）：user_id 不设外键——注销时订单需「匿名化」（user_id 置空串）
 * 而非级联删除（01 P1-4），外键会把置空串判为违规。id 由 S2 生成（MX+时间段+随机段，不可枚举）。
 */
export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    plan: text("plan").notNull(),
    period: text("period").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("CNY"),
    channel: text("channel").notNull().default("wechat"),
    status: text("status").notNull().default("pending"),
    gatewayRef: text("gateway_ref"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    paidAt: integer("paid_at"),
    settledAt: integer("settled_at"),
    /** 沙箱一次性支付票据的 sha256（下单生成，settle 成功即焚=置 NULL；仅沙箱驱动使用） */
    sandboxTokenHash: text("sandbox_token_hash"),
    /** 运营备注（管理台手动补单/审核记录；01 §5.4 订单区「手动补单+备注」） */
    note: text("note").notNull().default(""),
    /** 退款登记时间（A-124：refunded 状态配套；未退款为 NULL） */
    refundedAt: integer("refunded_at"),
    /** 客户端下单幂等键（A-107：可空；非空时同 (user_id, client_request_id) 唯一） */
    clientRequestId: text("client_request_id"),
  },
  (t) => [
    check("orders_period_check", sql`${t.period} IN ('month','year')`),
    check(
      "orders_status_check",
      sql`${t.status} IN ('pending','paid','closed','expired','refunded')`,
    ),
    index("idx_orders_user").on(t.userId, t.createdAt),
    index("idx_orders_status").on(t.status, t.expiresAt),
    uniqueIndex("idx_orders_user_client_req")
      .on(t.userId, t.clientRequestId)
      .where(sql`${t.clientRequestId} IS NOT NULL`),
  ],
);

/**
 * 支付流水（01 §5.2：settle 事务内「订单置 paid + 订阅延期 + 写 payments + 写审计」）。
 * 与订单一对一（每笔订单成功结算恰好一条流水）；raw_ref 只存网关流水号等非敏感引用。
 */
export const payments = sqliteTable(
  "payments",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id").notNull(),
    gateway: text("gateway").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("CNY"),
    paidAt: integer("paid_at").notNull(),
    rawRef: text("raw_ref").notNull().default(""),
  },
  (t) => [index("idx_payments_order").on(t.orderId)],
);

/**
 * 账号云快照（快照同步 v2，对齐 js/sync.js 账号通道契约）：
 * 每用户一行全量快照 + 单调递增 version（乐观锁）。
 * 契约要点（js/sync.js 实读）：push 带 ?base_version= 冲突即 409；
 * pull 带 If-Moox-Version 条件头一致即 304；快照体为原样 JSON（batch-06 C1 后客户端写 moox-sync/1；历史快照为 keptab-sync/1，双格式兼容读）。
 */
export const syncSnapshots = sqliteTable("sync_snapshots", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  version: integer("version").notNull().default(0),
  /** 快照 JSON 原文（含 lists/readlater/settings 与双域墓碑；batch-06 C1 后新快照为 moox-sync/1，历史为 keptab-sync/1） */
  data: text("data").notNull(),
  /** 快照字节数（me/usage 展示与体积上限校验） */
  size: integer("size").notNull().default(0),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [
  // batch-07 F-05：保留期 GC 按 updated_at 过滤；无索引时每次 push/pull 都是全表扫描
  index("idx_sync_snapshots_updated").on(t.updatedAt),
]);

/** AI 按账号按日用量（配额 429 依据，S2 计数事务化时使用） */
export const aiUsage = sqliteTable("ai_usage", {
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  used: integer("used").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.userId, t.date] })]);

/**
 * AI 会话（云同步域，契约同 v1：LWW+墓碑）。
 * 主键为复合 (user_id, id)（迁移 0002，修复 03 报告遗留 #1）：会话 id 按「用户内唯一」语义，
 * 跨用户同 id 各归各（v1 隔离语义）；全局单列 id 主键会使第二用户 PUT 撞 SQLITE_CONSTRAINT 500。
 */
export const aiSessions = sqliteTable(
  "ai_sessions",
  {
    id: text("id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("新对话"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("idx_ai_sessions_user").on(t.userId, t.updatedAt),
  ],
);

/**
 * AI 会话消息：user_id 冗余入表并与 session_id 组成复合外键指向 ai_sessions(user_id, id)
 * ——SQLite 要求外键目标列必须含主键/唯一约束，id 不再全局唯一后单列外键不成立；
 * 消息主键同步扩为 (user_id, session_id, idx)，所有按会话取删消息的查询必须带 userId。
 */
export const aiMessages = sqliteTable("ai_messages", {
  userId: text("user_id").notNull(),
  sessionId: text("session_id").notNull(),
  idx: integer("idx").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  at: integer("at").notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.sessionId, t.idx] }),
  foreignKey({
    name: "ai_messages_session_fk",
    columns: [t.userId, t.sessionId],
    foreignColumns: [aiSessions.userId, aiSessions.id],
  }).onDelete("cascade"),
]);

/** 删除墓碑（LWW 复活收敛） */
export const aiTombstones = sqliteTable("ai_tombstones", {
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  deletedAt: integer("deleted_at").notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.sessionId] })]);

/** 管理台运行时配置（features/plans/channels/AI 上游指纹），value 为 JSON 字符串；S2 接入 */
export const appConfig = sqliteTable("app_config", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * AI 上游通道（AI 配置完整化 · API 中转框架形态）：多协议上游（openai/anthropic/gemini）。
 * - api_key 只写不回显（同 aiUpstream.key 红线：任何 API 响应与日志绝不回显，控制台「留空=不变」）；
 * - models_json 为 fetch-models 从上游拉取并归一化的 [{id,label?}] JSON 串；
 * - priority 升序 = 路由优先级：请求 model 在 enabled 通道内按 priority 顺序找首个包含者；
 * - 生效语义：enabled=false 即时从用户侧 models 列表与 chat 路由剔除（运营配置，不随模式销毁）。
 */
export const aiChannels = sqliteTable(
  "ai_channels",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    protocol: text("protocol").notNull().default("openai"),
    baseUrl: text("base_url").notNull().default(""),
    /** 只写不回显：SELECT 结果不出服务端；响应一律经 channelView 转换为 hasKey 形态 */
    apiKey: text("api_key").notNull().default(""),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    priority: integer("priority").notNull().default(100),
    modelsJson: text("models_json").notNull().default("[]"),
    lastFetchAt: integer("last_fetch_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check(
      "ai_channels_protocol_check",
      sql`${t.protocol} IN ('openai','anthropic','gemini')`,
    ),
    index("idx_ai_channels_enabled").on(t.enabled, t.priority),
  ],
);

/** 服务端提示词库（本波：admin CRUD + 用户侧只读 enabled 列表；扩展端消费留待下波） */
export const aiPrompts = sqliteTable("ai_prompts", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  content: text("content").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * AI 代理请求流水（运营统计：每次经通道/旧上游的代理请求一行；沙箱 canned 应答不落行）。
 * user_id 不设外键（同 orders 语义）：注销后流水保留供运营对账，channel_id 空串 = 旧 env 上游。
 */
export const aiUsageLog = sqliteTable(
  "ai_usage_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull(),
    channelId: text("channel_id").notNull().default(""),
    model: text("model").notNull().default(""),
    at: integer("at").notNull(),
    status: text("status").notNull().default("ok"),
  },
  (t) => [
    check("ai_usage_log_status_check", sql`${t.status} IN ('ok','error')`),
    index("idx_ai_usage_log_at").on(t.at),
    index("idx_ai_usage_log_user").on(t.userId, t.at),
  ],
);

/** 审计日志（只追加；01 裁决 15：涉钱涉号系统无审计不可上线） */
export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at").notNull(),
    actor: text("actor").notNull().default(""),
    action: text("action").notNull(),
    target: text("target").notNull().default(""),
    detail: text("detail").notNull().default(""),
    ip: text("ip").notNull().default(""),
  },
  (t) => [index("idx_audit_at").on(t.at), index("idx_audit_action").on(t.action, t.at)],
);

/**
 * 稍后读全文库（阶段 B，2026-11-15）：保存/首读时服务端解析一次，正文与图片资产入库。
 * 设计对齐 Pocket/karakeep（调研结论）：解析在入库时做一次而非阅读时反复做；内容与元数据
 * 分存；图片重托管（防盗链/离线/原站下线都在此一步解决）。html 为 extractReadableHtml
 * 白名单净化产物 gzip+base64（自托管 sqlite 存 base64 通用性优先，单条 ≤150KB 上限）。
 */
export const rlArticles = sqliteTable(
  "rl_articles",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** sha256(canonical url)：扩展/前端传原 url，服务端规范化后哈希 */
    urlHash: text("url_hash").notNull(),
    url: text("url").notNull(),
    /** 净化 HTML（gzip+base64）；文本 text 明文（AI 上下文/搜索降级用） */
    html: text("html").notNull(),
    text: text("text").notNull().default(""),
    contentHash: text("content_hash").notNull(),
    bytes: integer("bytes").notNull().default(0),
    assetCount: integer("asset_count").notNull().default(0),
    fetchedAt: integer("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.urlHash] })],
);

/** 图片资产（重托管产物）：id 随机直暴露于 URL，访问签名见 services/rl-store.ts */
export const rlAssets = sqliteTable(
  "rl_assets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    urlHash: text("url_hash").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull().default(0),
    /** base64 原始字节（单图 ≤5MB 上限） */
    data: text("data").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_rl_assets_article").on(t.userId, t.urlHash)],
);
