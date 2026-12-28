import { asc, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiChannels, aiPrompts, aiSessions, aiUsageLog, user } from "../db/schema.js";
import type { AiDownstreamEntry, AiDownstreamTarget, RuntimeConfig } from "./runtime-config.js";
import type { MooxMode } from "./mode.js";
import type { AiProtocol, ProtocolModel } from "./ai-protocols.js";

/**
 * AI 通道服务（AI 配置完整化 · API 中转框架形态；R1-product P0-1 修复，2026-11-04；
 * B43 下游模型映射增补，2026-11-06）：
 * - 通道 CRUD / 视图转换（api_key 只写不回显：SELECT 结果不出服务端，响应一律经 channelView 转 hasKey）；
 * - **模型手录**：创建/编辑可直接提交 models 数组（与 fetch-models 归一落库同构）——
 *   上游不实现 /models 的中转站也能配置模型清单；
 * - 路由解析：请求 model → enabled **且含模型**的通道按 priority 升序找首个包含者；
 *   **空模型通道不参与路由**（R1-product P0-1：不压制回落）；
 * - **下游映射（B43）**：aiDownstream 已配置时，插件 model = 下游 id → pickDownstreamTarget 按
 *   targets 有序链找首个可用出口（channel enabled 且含 target.model）→ **转发上游用 target.model**；
 *   全 target 不可用 → 走既有回落链（直连匹配/legacy/沙箱/503）；未配置 = 维持现状直连匹配；
 * - 模型目录：下游映射已配置（含 enabled 条目）→ 目录 = 下游 id（aiPlanModels 档位过滤作用于
 *   下游 id）；未配置 → enabled 通道（仅含模型者）models_json 并集（priority 序去重）→ 档位映射
 *   过滤 → /api/v2/ai/models 与 chat 白名单同源；**全部 enabled 通道均无模型 = 视同无通道**；
 * - 模式联动：local 无（含模型的）通道 = 旧 env 上游/沙箱 canned；production 无 = 目录空 + chat 503；
 * - usage 落账：ai_usage_log 逐代理请求一行（status ok/error；沙箱 canned 不落行），失败不阻塞主链路；
 *   **model 字段恒记插件侧 id**（用户消费口径；下游映射不改写流水口径）。
 */

// ---- 视图与解析 ----

/** ai_channels 行视图（api_key 永不出现；hasKey 只回形态） */
export type ChannelView = {
  id: string;
  name: string;
  protocol: AiProtocol;
  baseUrl: string;
  enabled: boolean;
  priority: number;
  models: ProtocolModel[];
  lastFetchAt: number | null;
  hasKey: boolean;
  createdAt: number;
  updatedAt: number;
};

export type ChannelRow = typeof aiChannels.$inferSelect;

/** 行 → 视图（红线：apiKey 只转 hasKey 形态，任何调用方不得旁路） */
export function channelView(row: ChannelRow): ChannelView {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol as AiProtocol,
    baseUrl: row.baseUrl,
    enabled: row.enabled,
    priority: row.priority,
    models: parseModelsJson(row.modelsJson),
    lastFetchAt: row.lastFetchAt ?? null,
    hasKey: Boolean(row.apiKey),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** models_json 解析（脏数据容错：非数组/缺 id 条目丢弃；label=id 时省略） */
export function parseModelsJson(raw: string): ProtocolModel[] {
  let arr: unknown;
  try {
    arr = JSON.parse(raw || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out: ProtocolModel[] = [];
  const seen = new Set<string>();
  for (const m of arr) {
    const id = m && typeof m === "object" && typeof (m as Record<string, unknown>).id === "string"
      ? ((m as Record<string, unknown>).id as string).trim()
      : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = m && typeof m === "object" && typeof (m as Record<string, unknown>).label === "string"
      ? ((m as Record<string, unknown>).label as string).trim()
      : "";
    out.push(label && label !== id ? { id, label } : { id });
  }
  return out;
}

// ---- 通道 CRUD ----

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** 全量通道（priority 升序，同序按创建时间；管理台列表用） */
export function listChannels(db: Db): ChannelRow[] {
  return db.select().from(aiChannels).orderBy(asc(aiChannels.priority), asc(aiChannels.createdAt)).all();
}

/** enabled 通道（路由/目录用；priority 升序 = 优先级） */
export function listEnabledChannels(db: Db): ChannelRow[] {
  return db.select().from(aiChannels)
    .where(eq(aiChannels.enabled, true))
    .orderBy(asc(aiChannels.priority), asc(aiChannels.createdAt))
    .all();
}

export function getChannel(db: Db, id: string): ChannelRow | undefined {
  return db.select().from(aiChannels).where(eq(aiChannels.id, id)).get();
}

export type ChannelInput = {
  name: string;
  protocol: AiProtocol;
  baseUrl: string;
  /** 只写：空串 = 不变（update 时）；create 时即初始值 */
  apiKey: string;
  enabled: boolean;
  priority: number;
  /** 手录模型清单（R1-product P0-1）：与 fetch-models 归一落库同构；缺省 = 不改动（update）/空（create） */
  models?: ProtocolModel[];
};

/** 单通道模型上限（防误提交超大清单；fetch-models 同量级） */
const MAX_MODELS_PER_CHANNEL = 200;

/**
 * 手录模型入参归一（宽容解析 + 去重 + 上限钳制）：
 * 接受 [{id,label?}] 或字符串数组（字符串支持 "id|label" 管道分隔，控制台逗号/换行拆分后的产物）。
 * 脏条目（缺 id / 空 id / 超 200 条）丢弃或截断，不抛错。
 */
export function normalizeModelsInput(raw: unknown): ProtocolModel[] {
  if (!Array.isArray(raw)) return [];
  const out: ProtocolModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_MODELS_PER_CHANNEL) break;
    let id = "";
    let label = "";
    if (typeof item === "string") {
      const s = item.trim();
      if (!s) continue;
      const pipe = s.indexOf("|");
      id = (pipe >= 0 ? s.slice(0, pipe) : s).trim();
      label = pipe >= 0 ? s.slice(pipe + 1).trim() : "";
    } else if (item && typeof item === "object") {
      const o = item as Record<string, unknown>;
      id = typeof o.id === "string" ? o.id.trim() : "";
      label = typeof o.label === "string" ? o.label.trim() : "";
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(label && label !== id ? { id, label } : { id });
  }
  return out;
}

export function createChannel(db: Db, input: ChannelInput): ChannelRow {
  const now = Date.now();
  const row = {
    id: newId("aich"),
    name: input.name,
    protocol: input.protocol,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    enabled: input.enabled,
    priority: input.priority,
    modelsJson: JSON.stringify(input.models ?? []),
    lastFetchAt: null as number | null,
    createdAt: now,
    updatedAt: now,
  };
  db.insert(aiChannels).values(row).run();
  return row as ChannelRow;
}

/** 更新通道（key 空串/缺省 = 保留旧值——与 aiUpstream.key「留空=不变」同红线；
 *  models 数组字段缺省 = 不改动；显式传数组（含空数组）= 整表替换，与 fetch-models 同语义） */
export function updateChannel(db: Db, id: string, patch: Partial<ChannelInput>): ChannelRow | undefined {
  const cur = getChannel(db, id);
  if (!cur) return undefined;
  const next: Partial<ChannelRow> = { updatedAt: Date.now() };
  if (patch.name != null) next.name = patch.name;
  if (patch.protocol != null) next.protocol = patch.protocol;
  if (patch.baseUrl != null) next.baseUrl = patch.baseUrl;
  if (patch.apiKey != null && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim();
  if (patch.enabled != null) next.enabled = patch.enabled;
  if (patch.priority != null) next.priority = patch.priority;
  if (patch.models != null) next.modelsJson = JSON.stringify(patch.models);
  db.update(aiChannels).set(next).where(eq(aiChannels.id, id)).run();
  return getChannel(db, id);
}

export function deleteChannel(db: Db, id: string): boolean {
  return db.delete(aiChannels).where(eq(aiChannels.id, id)).run().changes > 0;
}

/** fetch-models 结果落库（models_json + last_fetch_at） */
export function saveChannelModels(db: Db, id: string, models: ProtocolModel[], at = Date.now()): void {
  db.update(aiChannels)
    .set({ modelsJson: JSON.stringify(models), lastFetchAt: at, updatedAt: at })
    .where(eq(aiChannels.id, id))
    .run();
}

// ---- 路由解析与模型目录 ----

/** 请求 model → enabled **且含模型**的通道按 priority 找首个包含者（无 → null，走回落链）。
 *  空模型通道天然不含任何 model（some 恒 false），此处再显式跳过以自证语义（R1-product P0-1）。 */
export function pickChannelForModel(db: Db, model: string): ChannelRow | undefined {
  for (const ch of listEnabledChannels(db)) {
    const models = parseModelsJson(ch.modelsJson);
    if (!models.length) continue; // 空模型通道不参与路由
    if (models.some((m) => m.id === model)) return ch;
  }
  return undefined;
}

// ---- B43 下游模型映射（路由与目录） ----

/** enabled 且按 sort 升序的下游映射条目（列表/目录序；同序保持配置顺序稳定） */
export function listEnabledDownstream(runtime: RuntimeConfig): AiDownstreamEntry[] {
  const list = runtime.aiDownstream ?? [];
  return list
    .filter((e) => e.enabled)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.sort - b.e.sort || a.i - b.i)
    .map((x) => x.e);
}

/** 下游映射是否已配置（B43-product P1 收紧：≥1 条 enabled **且含 ≥1 target** 的条目才视为
 *  配置态——空 target 条目本就不可路由，若也翻转目录口径会把插件模型目录静默切空） */
export function downstreamConfigured(runtime: RuntimeConfig): boolean {
  return (runtime.aiDownstream ?? []).some((e) => e.enabled && (e.targets ?? []).length > 0);
}

/** 下游映射单 target 可用性：channelId 存在、channel enabled 且模型清单含 target.model（软校验的执行面） */
function downstreamTargetChannel(db: Db, target: AiDownstreamTarget): ChannelRow | undefined {
  const ch = getChannel(db, target.channelId);
  if (!ch || !ch.enabled) return undefined;
  const models = parseModelsJson(ch.modelsJson);
  if (!models.some((m) => m.id === target.model)) return undefined;
  return ch;
}

export type DownstreamHit = { channel: ChannelRow; upstreamModel: string };

/**
 * 插件 model（下游 id）→ targets 有序回落链找**首个可用**出口（channel enabled 且含 target.model）。
 * 可用性为配置级判定（不含上游运行时健康）——转发失败走既有 502/回滚语义，不重试下一 target。
 * 未命中（id 不存在 / targets 全不可用）→ undefined，调用方走既有回落链。
 */
export function pickDownstreamTarget(db: Db, runtime: RuntimeConfig, model: string): DownstreamHit | undefined {
  if (!downstreamConfigured(runtime)) return undefined;
  const entry = (runtime.aiDownstream ?? []).find((e) => e.enabled && e.id === model);
  if (!entry) return undefined;
  for (const t of entry.targets) {
    const ch = downstreamTargetChannel(db, t);
    if (ch) return { channel: ch, upstreamModel: t.model };
  }
  return undefined;
}

export type AiCatalog = {
  models: Array<{ id: string; label: string }>;
  /** downstream=下游映射 id；channels=通道并集；legacy=旧 env 白名单（local 无含模型通道）；none=production 无含模型通道（目录空） */
  source: "downstream" | "channels" | "legacy" | "none";
};

/**
 * 用户侧模型目录（/api/v2/ai/models 与 chat 白名单同源）：
 * **下游映射已配置（含 enabled 条目）→ 目录 = 下游 id**（label 透传，sort 升序；aiPlanModels
 * 档位过滤作用于**下游 id**——未配置=全量，配置后仅列表内下游 id 对该档可见/可用）；
 * 未配置 → enabled 且**含模型**的通道 models 并集（priority 序去重）→ 档位映射过滤。
 * **下游无 enabled 条目且全部 enabled 通道均无模型 = 视同无通道**（R1-product P0-1：不再压制回落）
 * ——local 回落旧白名单（chat 走旧上游或沙箱 canned）、production 目录空（503）。
 */
export function userAiModels(db: Db, runtime: RuntimeConfig, planKey: string, mode: MooxMode): AiCatalog {
  let base: Array<{ id: string; label: string }>;
  let source: AiCatalog["source"];
  const ds = listEnabledDownstream(runtime);
  if (ds.length) {
    // B43：下游映射优先——目录 = 下游 id（通道并集口径整体让位；targets 不可用性由 chat 回落链兜底）
    base = ds.map((e) => ({ id: e.id, label: e.label || e.id }));
    source = "downstream";
  } else {
    const channels = listEnabledChannels(db).filter((ch) => parseModelsJson(ch.modelsJson).length > 0);
    if (channels.length) {
      base = [];
      source = "channels";
      const seen = new Set<string>();
      for (const ch of channels) {
        for (const m of parseModelsJson(ch.modelsJson)) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          base.push({ id: m.id, label: m.label ?? m.id });
        }
      }
    } else if (mode === "local") {
      // local 无含模型通道 → 旧 env/管理台白名单（chat 走旧上游或沙箱 canned）
      base = runtime.aiModels.map((id) => ({ id, label: id }));
      source = "legacy";
    } else {
      // production 无含模型通道：目录空（models=[]），chat 出 503 AI_NO_CHANNEL
      base = [];
      source = "none";
    }
  }
  // 档位过滤：映射已配置且该档在映射内 → 仅列表内模型；映射未配置/该档不在映射内 = 全量
  const mapping = runtime.aiPlanModels;
  const allow = mapping?.[planKey];
  if (mapping && Array.isArray(allow)) {
    const set = new Set(allow);
    return { models: base.filter((m) => set.has(m.id)), source };
  }
  return { models: base, source };
}

/** 是否存在任一可用 AI 出口（enabled **且含模型**的通道 / 有可用 target 的下游映射 / 旧 env 上游）
 *  ——production 警示 ai-no-channel 数据源（空模型 enabled 通道与 targets 全不可用的下游条目
 *  不算可用出口，与回落链口径一致）。 */
export function aiChannelReady(db: Db, runtime: RuntimeConfig): boolean {
  for (const ch of listEnabledChannels(db)) {
    if (parseModelsJson(ch.modelsJson).length > 0) return true;
  }
  // 下游映射：任一 enabled 条目存在可用 target 即算可用出口（B43）
  for (const e of runtime.aiDownstream ?? []) {
    if (!e.enabled) continue;
    if (e.targets.some((t) => downstreamTargetChannel(db, t))) return true;
  }
  const up = runtime.aiUpstream;
  return Boolean(up.base && up.key);
}

/** enabled 通道数（总览卡/横幅用） */
export function aiChannelCount(db: Db): number {
  const row = db.select({ n: sql<number>`count(*)` }).from(aiChannels).where(eq(aiChannels.enabled, true)).get();
  return Number(row?.n ?? 0);
}

// ---- usage 落账（ai_usage_log；逐代理请求一行；沙箱 canned 不落行） ----

export function logAiUsage(db: Db, entry: { userId: string; channelId: string; model: string; status: "ok" | "error" }): void {
  try {
    db.insert(aiUsageLog)
      .values({ userId: entry.userId, channelId: entry.channelId, model: entry.model, at: Date.now(), status: entry.status })
      .run();
  } catch {
    // 流水失败不阻塞主链路（代理响应优先）；下次请求继续落账
  }
}

// ---- 管理台用量聚合（GET /api/v2/admin/ai/usage?days=） ----

export type AiUsageAggregate = {
  days: number;
  range: { from: number; to: number };
  /** 按通道汇总（channelId="" 为旧 env 上游；已删通道名称回退 "(已删除)"） */
  byChannel: Array<{ channelId: string; name: string; calls: number; errors: number }>;
  byModel: Array<{ model: string; calls: number }>;
  byDate: Array<{ date: string; calls: number }>;
  /** 每用户：代理调用数 + 云端会话数（会话隔离运营视图） */
  users: Array<{ userId: string; email: string; calls: number; sessions: number }>;
  /** B43 看板：最近 10 条失败流水（error 行；model=插件侧 id；已删通道/注销用户回退占位） */
  recentErrors: Array<{ at: number; channelId: string; name: string; model: string; email: string }>;
};

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 近 N 天用量聚合（本地时区按日；行级聚合在 JS 侧完成——流水规模可控，免 SQL 方言歧义） */
export function usageAggregate(db: Db, days: number, now = Date.now()): AiUsageAggregate {
  const to = now;
  const from = now - (days - 1) * 86_400_000;
  const rows = db.select().from(aiUsageLog).where(gte(aiUsageLog.at, from)).all();

  const byChannel = new Map<string, { calls: number; errors: number }>();
  const byModel = new Map<string, number>();
  const byDate = new Map<string, number>();
  const byUser = new Map<string, number>();
  for (const r of rows) {
    const c = byChannel.get(r.channelId) ?? { calls: 0, errors: 0 };
    c.calls += 1;
    if (r.status === "error") c.errors += 1;
    byChannel.set(r.channelId, c);
    if (r.status === "ok") {
      byModel.set(r.model, (byModel.get(r.model) ?? 0) + 1);
      const dk = localDateKey(r.at);
      byDate.set(dk, (byDate.get(dk) ?? 0) + 1);
    }
    byUser.set(r.userId, (byUser.get(r.userId) ?? 0) + 1);
  }

  const nameOf = (id: string): string => {
    if (!id) return ""; // 旧 env 上游（channel_id 空串）
    return getChannel(db, id)?.name ?? "(已删除)";
  };

  // 每用户会话数（ai_sessions 复合主键 (user_id,id)；与调用数内连接为完整运营视图）
  const sessionRows = db
    .select({ userId: aiSessions.userId, n: sql<number>`count(*)` })
    .from(aiSessions)
    .groupBy(aiSessions.userId)
    .all();
  const sessionsByUser = new Map(sessionRows.map((r) => [r.userId, Number(r.n)]));
  const userIds = new Set<string>([...byUser.keys(), ...sessionsByUser.keys()]);
  const users = [...userIds].map((uid) => {
    const u = db.select({ email: user.email }).from(user).where(eq(user.id, uid)).get();
    return {
      userId: uid,
      email: u?.email ?? "(已注销)",
      calls: byUser.get(uid) ?? 0,
      sessions: sessionsByUser.get(uid) ?? 0,
    };
  }).sort((a, b) => b.calls - a.calls || b.sessions - a.sessions).slice(0, 50);

  // 最近 10 条失败流水（error 行，时间倒序；看板「最近 AI 错误」卡数据源，B43）
  const errRows = rows.filter((r) => r.status === "error").sort((a, b) => b.at - a.at).slice(0, 10);
  const recentErrors = errRows.map((r) => {
    const u = db.select({ email: user.email }).from(user).where(eq(user.id, r.userId)).get();
    return {
      at: r.at,
      channelId: r.channelId,
      name: nameOf(r.channelId),
      model: r.model,
      email: u?.email ?? "(已注销)",
    };
  });

  return {
    days,
    range: { from, to },
    byChannel: [...byChannel.entries()]
      .map(([channelId, v]) => ({ channelId, name: nameOf(channelId), ...v }))
      .sort((a, b) => b.calls - a.calls),
    byModel: [...byModel.entries()]
      .map(([model, calls]) => ({ model, calls }))
      .sort((a, b) => b.calls - a.calls),
    byDate: [...byDate.entries()]
      .map(([date, calls]) => ({ date, calls }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    users,
    recentErrors,
  };
}

// ---- 提示词库（admin CRUD + 用户侧 enabled 只读列表） ----

export type PromptView = {
  id: string;
  title: string;
  content: string;
  enabled: boolean;
  sort: number;
  createdAt: number;
  updatedAt: number;
};

type PromptRow = typeof aiPrompts.$inferSelect;

export function promptView(row: PromptRow): PromptView {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    enabled: row.enabled,
    sort: row.sort,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function listPrompts(db: Db): PromptRow[] {
  return db.select().from(aiPrompts).orderBy(asc(aiPrompts.sort), desc(aiPrompts.updatedAt)).all();
}

/** 用户侧：仅 enabled（sort 升序） */
export function listEnabledPrompts(db: Db): PromptRow[] {
  return db.select().from(aiPrompts)
    .where(eq(aiPrompts.enabled, true))
    .orderBy(asc(aiPrompts.sort), desc(aiPrompts.updatedAt))
    .all();
}

export type PromptInput = { title: string; content: string; enabled: boolean; sort: number };

export function createPrompt(db: Db, input: PromptInput): PromptRow {
  const now = Date.now();
  const row = { id: newId("aprm"), ...input, createdAt: now, updatedAt: now };
  db.insert(aiPrompts).values(row).run();
  return row as PromptRow;
}

/** 更新提示词（全字段覆写；管理台表单为全量编辑语义） */
export function updatePrompt(db: Db, id: string, patch: Partial<PromptInput>): PromptRow | undefined {
  const cur = db.select().from(aiPrompts).where(eq(aiPrompts.id, id)).get();
  if (!cur) return undefined;
  const next: Partial<PromptRow> = { updatedAt: Date.now() };
  if (patch.title != null) next.title = patch.title;
  if (patch.content != null) next.content = patch.content;
  if (patch.enabled != null) next.enabled = patch.enabled;
  if (patch.sort != null) next.sort = patch.sort;
  db.update(aiPrompts).set(next).where(eq(aiPrompts.id, id)).run();
  return db.select().from(aiPrompts).where(eq(aiPrompts.id, id)).get();
}

export function deletePrompt(db: Db, id: string): boolean {
  return db.delete(aiPrompts).where(eq(aiPrompts.id, id)).run().changes > 0;
}
