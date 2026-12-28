import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/index.js";
import { appConfig } from "../db/schema.js";
import { decryptOverlaySecrets, encryptOverlaySecrets } from "./config-secret.js";
import {
  DEFAULT_FEATURES,
  DEFAULT_PAY_CHANNELS,
  PLANS,
  mergeEntitlements,
  type Entitlements,
  type Features,
  type PlanDef,
  type PlanPrice,
} from "./features.js";

/**
 * 运行时配置（S2 · 交付 1）：三层覆盖
 *   内置默认（features.ts） ← config.json（可选，server/config.json，启动读入）
 *                          ← app_config 表（管理台写，即时生效 + 持久化）。
 * 覆盖键：features / plans / payChannels / aiModels / aiUpstream。
 *
 * 安全红线（00 §四.2 / 01 P1-5）：
 * - AI 上游 key 只存 app_config（value 为 JSON 字符串），任何 API 响应与日志绝不回显；
 *   管理台「留空=不变」语义由 setAdminPatch 保证（key 为空串时保留旧值）。
 * - getConfig 里 plans 的权益数字/price 做数字钳制，防脏数据导致负价格。
 *
 * 权益模型（改造 A，2026-11；R1-product P1-1 收敛，2026-11-04）：plans[k] = {name, price, entitlements, features}。
 * 兼容迁移（读侧映射）：旧 aiDailyQuota → entitlements.aiSummariesDaily；
 * 方案级 features 布尔矩阵恢复（01 §1.4：pro 全 true）——DEFAULT_FEATURES 为 admin 全局总开关，
 * 生效 features = 方案级值 ∧ 全局值（min，见 effectiveFeatures）。
 */

/** plans 覆盖层行形状：entitlements 子集 + features 子集 + 旧字段（aiDailyQuota 映射） */
export type PlanOverride = {
  name?: string;
  price?: Partial<PlanPrice>;
  entitlements?: Partial<Entitlements> & { aiDailyQuota?: number };
  /** 旧字段：仅向后兼容（读入映射到 entitlements.aiSummariesDaily；不再落原字段） */
  aiDailyQuota?: number;
  /** 方案级功能矩阵子集（R1-product P1-1 恢复；布尔收敛，未提交键取内置方案值） */
  features?: Partial<Features>;
};

export type RuntimeSnapshot = {
  features: Partial<Features>;
  plans: Record<string, PlanOverride>;
  payChannels: string[];
  aiModels: string[];
  aiUpstream: { base: string; key: string };
  /** 档位×模型映射（AI 配置完整化）：{free:["m1"],pro:["m1","m2"]}；缺省/空对象=未配置=全量 */
  aiPlanModels?: Record<string, string[]>;
  /** B43 下游模型映射（2026-11-06）：[{id,label,targets:[{channelId,model}],enabled,sort}]；
   *  id = 插件侧可见模型 id（/api/v2/ai/models 返回它），targets = 有序回落链（channelId+上游 model）。
   *  缺省/空数组 = 未配置 = 维持现状直连匹配（通道模型并集）。 */
  aiDownstream?: AiDownstreamEntry[];
  /** R9 新键：SMTP 运行时配置（pass 只写不回显；读取顺序 env ← config.json ← 管理台） */
  smtp: { host?: string; port?: number; secure?: boolean; user?: string; pass?: string; from?: string };
  /** 注册域名管控（§3.17）：mode 三态 + 黑/白名单（归一化后小写、无前导 @） */
  signupDomains?: SignupDomainsConfig;
  /** UI1（2026-11-13 用户需求）：登录页底部「说明」卡——服务侧开关 + 文案可自定义；
   *  text=中文文案，textEn=英文文案（英文界面取 textEn，为空回落 text）。
   *  enabled=false 时插件登录页隐藏该卡片；文案为空时插件回落内置文案。 */
  loginNote?: LoginNoteConfig;
};

/** 登录页底部说明配置（UI1）：开关 + 双语自定义文案 */
export type LoginNoteConfig = { enabled: boolean; text: string; textEn: string };

/** 注册域名管控配置（§3.17）：off=全放行（默认）/ blacklist=命中黑名单即拒 / whitelist=仅白名单内可注册。
 *  黑名单恒优先：whitelist 模式下同时命中黑名单仍拒。 */
export type SignupDomainsConfig = {
  mode: "off" | "blacklist" | "whitelist";
  blacklist: string[];
  whitelist: string[];
};

/** SMTP 生效配置（服务端内存形态；pass 绝不出现在任何响应/日志） */
export type SmtpConfig = { host: string; port: number; secure: boolean; user: string; pass: string; from: string };

/** app_config 表里允许出现的键（白名单；写侧校验；R9 增列 smtp；AI 配置完整化增列 aiPlanModels；§3.17 增列 signupDomains；B43 增列 aiDownstream；UI1 增列 loginNote） */
const CONFIG_KEYS = ["features", "plans", "payChannels", "aiModels", "aiUpstream", "aiPlanModels", "aiDownstream", "smtp", "signupDomains", "loginNote"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

const FEATURE_KEYS = Object.keys(DEFAULT_FEATURES) as (keyof Features)[];
/** 权益数字键（钳制 ≥0）/ 布尔键（收敛）——plans 合并与写侧共用 */
const ENT_NUM_KEYS = ["aiSummariesDaily", "devices", "capacityBytes"] as const;
const ENT_BOOL_KEYS = ["syncTabs", "syncReadlater"] as const;

/** 注册域名管控（§3.17）：单侧名单上限（黑/白名单各 500 条，超出部分剔除） */
export const SIGNUP_DOMAIN_LIST_MAX = 500;
/** 域名形状校验：至少一个点分标签，标签为字母/数字/连字符（ASCII；IDN 由管理员先转 punycode） */
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** 归一单条域名：trim → 去前导 @（可连续多个）→ 小写。返回 null 表示形状非法（剔除）。 */
export function normalizeOneDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!s || !DOMAIN_RE.test(s)) return null;
  return s;
}

/**
 * 注册域名名单归一：逐条 normalizeOneDomain → 去重（保持首次出现顺序）→ 上限 500 条。
 * 非法条目策略（§3.17 交付注记）：**剔除 + 计数**（不整批拒绝——管理台批量粘贴容错更好），
 * dropped 数由调用方落审计 warn；本函数为纯函数，写侧（setAdminPatch）与读侧（getter）、
 * admin 路由审计共用同一实现。
 */
export function normalizeDomainList(input: unknown): { clean: string[]; dropped: number } {
  const arr = Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const clean: string[] = [];
  let dropped = 0;
  for (const item of arr) {
    const d = normalizeOneDomain(item);
    if (!d) { dropped += 1; continue; }
    if (seen.has(d)) { dropped += 1; continue; } // 重复条目按剔除计数（归一后比较）
    seen.add(d);
    if (clean.length >= SIGNUP_DOMAIN_LIST_MAX) { dropped += 1; continue; }
    clean.push(d);
  }
  return { clean, dropped };
}

/** 注册域名配置整体归一（读/写共用）：mode 非法回落 off；两侧名单各自 normalizeDomainList。 */
export function normalizeSignupDomains(raw: unknown): SignupDomainsConfig {
  const src = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const mode = src.mode === "blacklist" || src.mode === "whitelist" ? src.mode : "off";
  return {
    mode,
    blacklist: normalizeDomainList(src.blacklist).clean,
    whitelist: normalizeDomainList(src.whitelist).clean,
  };
}

/** 登录页说明文案上限（防误提交超大文本；管理台与写侧钳制） */
export const LOGIN_NOTE_MAX = 500;

/** 登录页「说明」配置归一（读/写共用，UI1）：enabled 缺省 true（保持既有可见行为）；
 *  文案钳制到 LOGIN_NOTE_MAX；非对象形状按「未配置」处理（enabled 默认开 + 空文案 = 内置文案）。 */
export function normalizeLoginNote(raw: unknown): LoginNoteConfig {
  const src = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  return {
    enabled: src.enabled === undefined ? true : Boolean(src.enabled),
    text: String(src.text ?? "").slice(0, LOGIN_NOTE_MAX),
    textEn: String(src.textEn ?? "").slice(0, LOGIN_NOTE_MAX),
  };
}

// ---- B43 下游模型映射（aiDownstream）----
// 插件侧 model id → 上游通道+上游模型 的有序映射链。裁剪决策（CONTRACT §10.13 尾部）：
// MCP 不可行（透传代理无工具执行循环）不实现；Skill 并入提示词库。本结构只承载「模型映射」一件事。

/** 下游映射单条回落目标：channelId = ai_channels 行 id；model = 转发上游时使用的模型名（≠ 插件侧 id） */
export type AiDownstreamTarget = { channelId: string; model: string };

/** 下游模型映射条目：id = 插件侧可见模型 id（/api/v2/ai/models 返回它）；targets 按序回落 */
export type AiDownstreamEntry = {
  id: string;
  label: string;
  targets: AiDownstreamTarget[];
  enabled: boolean;
  sort: number;
};

/** 下游映射条目上限（防误提交超大清单；与单通道模型上限同量级） */
export const AI_DOWNSTREAM_MAX = 200;
/** 单条下游映射的 targets 上限（回落链深度；超过部分剔除） */
export const AI_DOWNSTREAM_TARGETS_MAX = 20;

/** 归一单条 target：channelId/model 均须非空字符串（trim 后），否则剔除返回 null */
function normalizeDownstreamTarget(raw: unknown): AiDownstreamTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const channelId = typeof o.channelId === "string" ? o.channelId.trim() : "";
  const model = typeof o.model === "string" ? o.model.trim() : "";
  if (!channelId || !model) return null;
  return { channelId, model };
}

/**
 * 下游模型映射归一（读/写共用纯函数，与 normalizeDomainList 同策略）：
 * - 非数组 → 空列表（写侧把非数组形状视为未提供，读侧视为未配置）；
 * - 条目须为对象且 id 非空；**id 全表唯一**（重复条目剔除计数）；label 缺省 = id；
 * - targets：逐条 normalizeDownstreamTarget，同 (channelId,model) 去重，上限 20 条，脏条目剔除；
 * - enabled 缺省 true；sort 数字 ≥0 缺省 0；上限 200 条（超出剔除计数）。
 * 返回 clean + dropped（dropped 由调用方落审计 warn，原始脏数据绝不入审计）。
 */
export function normalizeDownstream(raw: unknown): { clean: AiDownstreamEntry[]; dropped: number } {
  const arr = Array.isArray(raw) ? raw : [];
  const clean: AiDownstreamEntry[] = [];
  const seenIds = new Set<string>();
  let dropped = 0;
  for (const item of arr) {
    if (clean.length >= AI_DOWNSTREAM_MAX) { dropped += 1; continue; }
    if (!item || typeof item !== "object" || Array.isArray(item)) { dropped += 1; continue; }
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    // id 字符白名单（B43-security P2-1）：OpenAI 兼容模型 id 形态（字母数字._-/），
    // 1~100 长度——拒绝路径分隔/空白/控制字符等异常 id（无害化，脏条目剔除计数）
    if (!/^[\w.\/-]{1,100}$/.test(id)) { dropped += 1; continue; }
    if (!id || seenIds.has(id)) { dropped += 1; continue; }
    const labelRaw = typeof o.label === "string" ? o.label.trim() : "";
    const targets: AiDownstreamTarget[] = [];
    const seenT = new Set<string>();
    for (const t of Array.isArray(o.targets) ? o.targets : []) {
      if (targets.length >= AI_DOWNSTREAM_TARGETS_MAX) { dropped += 1; continue; }
      const nt = normalizeDownstreamTarget(t);
      if (!nt) { dropped += 1; continue; }
      const key = `${nt.channelId}\u0000${nt.model}`;
      if (seenT.has(key)) { dropped += 1; continue; }
      seenT.add(key);
      targets.push(nt);
    }
    const sortNum = Math.floor(Number(o.sort));
    seenIds.add(id);
    clean.push({
      id,
      label: labelRaw || id,
      targets,
      enabled: o.enabled === undefined ? true : Boolean(o.enabled),
      sort: Number.isFinite(sortNum) && sortNum >= 0 ? sortNum : 0,
    });
  }
  return { clean, dropped };
}

/** 归一邮箱 → 域名（trim → 小写 → 取最后一个 @ 之后；无 @ 或域名为空返回 null——交由上游格式校验兜底） */
export function domainOfEmail(email: string): string | null {
  const s = String(email ?? "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at <= 0 || at === s.length - 1) return null;
  const domain = s.slice(at + 1);
  return domain ? domain : null;
}

/** 注册域名判定（§3.17 权威语义）：黑名单恒优先（whitelist 模式命中黑名单仍拒）。
 *  off → 全放行；blacklist → 只看黑名单；whitelist → 仅白名单内（且不在黑名单）可注册。 */
export function signupDomainVerdict(
  cfg: SignupDomainsConfig,
  email: string,
): { allowed: boolean; domain: string; reason: "blacklist" | "not_whitelisted" | null } {
  const domain = domainOfEmail(email) ?? "";
  if (cfg.mode === "off" || !domain) return { allowed: true, domain, reason: null };
  const inBlack = cfg.blacklist.includes(domain);
  if (inBlack) return { allowed: false, domain, reason: "blacklist" };
  if (cfg.mode === "whitelist" && !cfg.whitelist.includes(domain)) {
    return { allowed: false, domain, reason: "not_whitelisted" };
  }
  return { allowed: true, domain, reason: null };
}

export class RuntimeConfig {
  /** 管理台覆盖层（app_config 表解析结果；save 后整体刷新） */
  #override: Partial<RuntimeSnapshot> = {};
  /** config.json 层（启动读入，进程内只读） */
  readonly #fileLayer: Partial<RuntimeSnapshot>;

  constructor(
    private readonly db: Db,
    /** AI 上游环境变量默认值（config.json 未覆盖时的兜底；管理台层仍可覆盖） */
    private readonly envUpstream: { base: string; key: string; models: string[] },
    fileLayer: Partial<RuntimeSnapshot>,
    /** SMTP 环境变量默认值（R9：MOOX_SMTP_*，作为运行时层缺省兜底） */
    private readonly envSmtp: { host: string; port: number; secure: boolean; user: string; pass: string; from: string } = { host: "", port: 0, secure: false, user: "", pass: "", from: "" },
  ) {
    this.#fileLayer = fileLayer;
    this.#loadFromDb();
  }

  /** 从 app_config 表读入管理台覆盖层（启动时 + 每次保存后） */
  #loadFromDb(): void {
    this.#override = {};
    const rows = this.db.select().from(appConfig).all();
    for (const row of rows) {
      if (!(CONFIG_KEYS as readonly string[]).includes(row.key)) continue;
      try {
        const val = JSON.parse(row.value) as unknown;
        // N-118：读取覆盖层时将 enc-cfg:v1: 信封解密回内存明文（历史明文原样兼容），内存 overlay 恒为明文
        (this.#override as Record<string, unknown>)[row.key] = decryptOverlaySecrets(row.key, val);
      } catch {
        // 单条脏数据不拖垮启动：跳过并留给下次管理台保存覆盖
      }
    }
  }

  /** 生效顺序：内置默认 ← config.json ← 管理台（app_config） */
  get featuresOverride(): Partial<Features> {
    return { ...(this.#fileLayer.features ?? {}), ...(this.#override.features ?? {}) };
  }

  get payChannels(): string[] {
    const c = this.#override.payChannels ?? this.#fileLayer.payChannels ?? DEFAULT_PAY_CHANNELS;
    const clean = c.filter((x) => typeof x === "string" && x.trim());
    return clean.length ? clean : DEFAULT_PAY_CHANNELS;
  }

  get aiModels(): string[] {
    const m = this.#override.aiModels ?? this.#fileLayer.aiModels ?? this.envUpstream.models;
    const clean = m.filter((x) => typeof x === "string" && x.trim());
    return clean.length ? clean : ["moox-lite", "moox-pro", "moox-max"];
  }

  get aiUpstream(): { base: string; key: string } {
    // 层级合并：env ← config.json ← 管理台（key 只在服务端内存中出现，绝不回显）
    type Up = { base: string; key: string };
    const file = (this.#fileLayer.aiUpstream ?? {}) as Partial<Up>;
    const admin = (this.#override.aiUpstream ?? {}) as Partial<Up>;
    return {
      // base 显式空串 = 清空旧上游走沙箱 canned（UI c.ai.basePh 与 setAdminPatch `src.base != null` 共同契约）；key 空串 = 不变
      base: String(admin.base ?? file.base ?? this.envUpstream.base ?? ""),
      key: String(admin.key ?? file.key ?? this.envUpstream.key ?? ""),
    };
  }

  /** 档位×模型映射（AI 配置完整化）：null = 未配置 = 各档全量可用；
   *  已配置时仅映射内列出的模型对该档可见/可用（未出现的档位键 = 全量）。 */
  get aiPlanModels(): Record<string, string[]> | null {
    const raw = this.#override.aiPlanModels ?? this.#fileLayer.aiPlanModels;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      const list = v.filter((x): x is string => typeof x === "string" && Boolean(x.trim()));
      out[k] = list;
    }
    return Object.keys(out).length ? out : null; // 空对象视为「未配置」（管理台清空保存的形态）
  }

  /** B43 下游模型映射：null = 未配置/空数组 = 维持现状直连匹配（通道模型并集）；
   *  已配置（≥1 条归一后的条目）= /api/v2/ai/models 返回下游 id、chat 按 targets 有序链路由。
   *  读出时整体归一（防历史脏数据），路由/目录侧拿到的恒为干净形状。 */
  get aiDownstream(): AiDownstreamEntry[] | null {
    const raw = this.#override.aiDownstream ?? this.#fileLayer.aiDownstream;
    if (raw === undefined || raw === null) return null;
    const { clean } = normalizeDownstream(raw);
    return clean.length ? clean : null; // 空数组 = 未配置（管理台清空保存的形态）
  }

  /** 方案表：内置 ← config.json ← 管理台（name/price/entitlements/features 子集字段；旧 aiDailyQuota 映射） */
  get plans(): Record<string, PlanDef> {
    const merged: Record<string, PlanDef> = JSON.parse(JSON.stringify(PLANS)) as Record<string, PlanDef>;
    const filePlans = this.#fileLayer.plans ?? {};
    const adminPlans = this.#override.plans ?? {};
    for (const layer of [filePlans, adminPlans]) {
      for (const [k, p] of Object.entries(layer)) {
        const target = merged[k];
        if (!target || typeof p !== "object" || p == null) continue;
        if (p.name != null) target.name = String(p.name);
        if (p.price && typeof p.price === "object") {
          target.price = {
            month: Math.max(0, Number(p.price.month ?? target.price.month) || 0),
            year: Math.max(0, Number(p.price.year ?? target.price.year) || 0),
          };
        }
        // 权益合并：entitlements 子集逐键覆盖（数字 ≥0 钳制 / 布尔收敛）；
        // 旧 aiDailyQuota 映射 aiSummariesDaily（显式权益键优先）。
        const legacy = (p as PlanOverride).aiDailyQuota;
        if (p.entitlements && typeof p.entitlements === "object") {
          target.entitlements = mergeEntitlements(target.entitlements, p.entitlements);
        } else if (legacy != null) {
          target.entitlements = mergeEntitlements(target.entitlements, { aiDailyQuota: legacy });
        }
        // 方案级 features 子集合并（R1-product P1-1 恢复；仅接受布尔键，未提交键保留内置值）
        const pf = (p as PlanOverride).features;
        if (pf && typeof pf === "object") {
          for (const fk of FEATURE_KEYS) {
            const v = (pf as Record<string, unknown>)[fk];
            if (typeof v === "boolean") target.features[fk] = v;
          }
        }
      }
    }
    return merged;
  }

  /** 生效权益（方案合并后；未知方案键回落 free） */
  effectiveEntitlements(planKey: string): Entitlements {
    const plan = this.plans[planKey] ?? this.plans["free"]!;
    return { ...plan.entitlements };
  }

  /** R9 SMTP 生效配置：env（MOOX_SMTP_*）← config.json ← 管理台（app_config 键 smtp）。
   *  pass 仅在服务端内存中出现——任何 API 响应/日志绝不回显（05 §3 表 #20 红线）。 */
  get smtpConfig(): SmtpConfig {
    const file = this.#fileLayer.smtp ?? {};
    const admin = this.#override.smtp ?? {};
    const port = (v: unknown): number => {
      const n = Math.floor(Number(v) || 0);
      return n >= 1 && n <= 65535 ? n : 0;
    };
    return {
      host: String(admin.host ?? file.host ?? this.envSmtp.host ?? ""),
      port: port(admin.port ?? file.port ?? this.envSmtp.port),
      secure: Boolean(admin.secure ?? file.secure ?? this.envSmtp.secure ?? false),
      user: String(admin.user ?? file.user ?? this.envSmtp.user ?? ""),
      pass: String(admin.pass ?? file.pass ?? this.envSmtp.pass ?? ""),
      from: String(admin.from ?? file.from ?? this.envSmtp.from ?? ""),
    };
  }

  /** SMTP 是否已配置（host 非空即视为配置；驱动选择依据，同 R9 驱动状态横幅口径） */
  get smtpConfigured(): boolean {
    return this.smtpConfig.host.trim().length > 0;
  }

  /** §3.17 注册域名管控生效配置：内置默认（off/空名单）← config.json ← 管理台。
   *  读出时整体归一（防历史脏数据），门控侧拿到的恒为干净形状。 */
  get signupDomains(): SignupDomainsConfig {
    const raw = this.#override.signupDomains ?? this.#fileLayer.signupDomains ?? {};
    return normalizeSignupDomains(raw);
  }

  /** UI1 登录页「说明」生效配置：内置默认（开 + 空文案=插件内置文案）← config.json ← 管理台。 */
  get loginNote(): LoginNoteConfig {
    const merged = {
      ...(this.#fileLayer.loginNote ?? {}),
      ...(this.#override.loginNote ?? {}),
    };
    return normalizeLoginNote(merged);
  }

  /** 生效 features = 方案级值 ∧ 全局总开关（min 语义；R1-product P1-1）。
   *  - 全局层（DEFAULT_FEATURES 默认全开 + 管理台覆盖）为 admin 熔断：关同键 → 全方案关；
   *  - 方案级值来自 plans[k].features（内置 ← config.json ← 管理台），未知方案键回落 free。 */
  effectiveFeatures(planKey: string): Features {
    const plan = this.plans[planKey] ?? this.plans["free"]!;
    const g = { ...DEFAULT_FEATURES, ...this.featuresOverride };
    return {
      aiAssistant: plan.features.aiAssistant && g.aiAssistant,
      autoOrganize: plan.features.autoOrganize && g.autoOrganize,
      aiExport: plan.features.aiExport && g.aiExport,
      integrations: plan.features.integrations && g.integrations,
      migration: plan.features.migration && g.migration,
    };
  }

  /**
   * 管理台写补丁（01 裁决 10/14 + P0-3）：全量校验后落 app_config 表并即时刷新内存。
   * aiUpstream.key 空串 = 不变（P0-3/01 裁决 14：key 不回显，「留空=不变」语义）。
   * 返回写入的键列表（审计 detail 用，不含任何 value）。
   */
  setAdminPatch(patch: {
    features?: unknown;
    plans?: unknown;
    payChannels?: unknown;
    aiModels?: unknown;
    aiUpstream?: unknown;
    aiPlanModels?: unknown;
    aiDownstream?: unknown;
    smtp?: unknown;
    signupDomains?: unknown;
    loginNote?: unknown;
  }): string[] {
    const written: string[] = [];
    const now = Date.now();
    // 事务化整批写入：任一字段形状/价格校验抛错时全部 upsert 整体回滚，内存覆盖层也不提前变更
    this.db.transaction(() => {

      if (patch.features && typeof patch.features === "object") {
        const clean: Partial<Features> = {};
        const src = patch.features as Record<string, unknown>;
        for (const k of FEATURE_KEYS) if (k in src) clean[k] = Boolean(src[k]);
        this.#upsert("features", clean, now);
        written.push("features");
      }
      if (Array.isArray(patch.payChannels)) {
        const clean = patch.payChannels.filter((x): x is string => typeof x === "string" && Boolean(x.trim()));
        this.#upsert("payChannels", clean, now);
        written.push("payChannels");
      }
      if (patch.plans && typeof patch.plans === "object") {
        // 只接受内置方案的子集字段（旧实现同语义：未知方案键忽略）。
        // 权益模型：plans[k] = {name, price, entitlements:{…五项子集}, features:{…布尔子集}}；
        // 旧字段兼容：aiDailyQuota 写入映射 aiSummariesDaily（显式权益键优先）。
        const src = patch.plans as Record<string, unknown>;
        const cur = { ...(this.#override.plans ?? {}) };
        for (const [k, p] of Object.entries(src)) {
          if (!PLANS[k] || typeof p !== "object" || p == null) continue;
          const sp = p as Record<string, unknown>;
          const entry: PlanOverride = { ...(cur[k] as PlanOverride | undefined ?? {}) };
          if (sp.name != null) entry.name = String(sp.name);
          // 旧字段：仅当未提供 entitlements（或其中无 aiSummariesDaily）时作为映射来源保留
          if (sp.aiDailyQuota != null && !(sp.entitlements && typeof sp.entitlements === "object" && "aiSummariesDaily" in (sp.entitlements as object))) {
            entry.entitlements = { ...(entry.entitlements ?? {}), aiDailyQuota: Math.max(0, Math.floor(Number(sp.aiDailyQuota) || 0)) };
          }
          if (sp.price && typeof sp.price === "object" && !Array.isArray(sp.price)) {
            const price = sp.price as Record<string, unknown>;
            const hasMonth = "month" in price && price.month !== undefined;
            const hasYear = "year" in price && price.year !== undefined;
            // A-123：仅更新显式提供的维度，未提供维度取当前生效基准价（绝不把缺省/空串写成 0）；
            // 空串、null、布尔、NaN/Infinity、负数一律抛错 → admin 路由层映射 400，原价格不变。
            const parsePriceDim = (v: unknown, dim: string): number => {
              if (typeof v === "string" && v.trim() === "") {
                throw new Error(`plans.${k}.price.${dim}: 不能为空字符串`);
              }
              if (typeof v !== "number" && typeof v !== "string") {
                throw new Error(`plans.${k}.price.${dim}: 必须为数值`);
              }
              const n = Number(v);
              if (!Number.isFinite(n) || n < 0) {
                throw new Error(`plans.${k}.price.${dim}: 必须为非负有限数值`);
              }
              return n;
            };
            if (hasMonth || hasYear) {
              const basePrice = this.plans[k]?.price ?? PLANS[k]!.price;
              entry.price = {
                month: hasMonth ? parsePriceDim(price.month, "month") : basePrice.month,
                year: hasYear ? parsePriceDim(price.year, "year") : basePrice.year,
              };
            }
          }
          // 权益五项子集写入（未提交键不改动；数字钳制/布尔收敛由 mergeEntitlements 在读侧完成，
          // 写侧同样钳制保证 app_config 落盘值干净）
          if (sp.entitlements && typeof sp.entitlements === "object") {
            const esrc = sp.entitlements as Record<string, unknown>;
            const clean: Record<string, number | boolean> = { ...(entry.entitlements ?? {}) };
            for (const nk of ENT_NUM_KEYS) {
              const rawVal = esrc[nk];
              if (rawVal !== undefined) {
                // U-110：aiSummariesDaily 允许 -1 = 不限（0 = 禁用）；拒绝空串被 Number('') 误转 0
                if (typeof rawVal === "string" && rawVal.trim() === "") continue;
                if (typeof rawVal !== "number" && typeof rawVal !== "string") continue;
                const n = Math.floor(Number(rawVal));
                if (Number.isFinite(n) && (n >= 0 || (nk === "aiSummariesDaily" && n === -1))) clean[nk] = n;
              }
            }
            for (const bk of ENT_BOOL_KEYS) {
              if (esrc[bk] !== undefined) clean[bk] = Boolean(esrc[bk]);
            }
            entry.entitlements = clean as PlanOverride["entitlements"];
          }
          // 方案级 features 子集写入（R1-product P1-1 恢复：布尔收敛，未提交键不改动）
          if (sp.features && typeof sp.features === "object") {
            const fsrc = sp.features as Record<string, unknown>;
            const cleanF: Partial<Features> = { ...(entry.features ?? {}) };
            for (const fk of FEATURE_KEYS) {
              if (fsrc[fk] !== undefined) cleanF[fk] = Boolean(fsrc[fk]);
            }
            entry.features = cleanF;
          }
          cur[k] = entry;
        }
        this.#upsert("plans", cur, now);
        written.push("plans");
      }
      if (Array.isArray(patch.aiModels)) {
        const clean = patch.aiModels.map((x) => String(x).trim()).filter(Boolean);
        if (!clean.length) {
          // 空列表会锁死 AI：跳过该键（同批其他合法键仍写入；若后续键抛错则整批事务回滚）
        } else {
          this.#upsert("aiModels", clean, now);
          written.push("aiModels");
        }
      }
      if (patch.aiPlanModels !== undefined) {
        // AI 配置完整化：档位×模型映射。对象形态 {planKey:[modelId]}；空对象 = 清除映射（回落全量）；
        // 空数组 = 该档显式置空（无可用模型）——与「未配置=全量」区分，空列表必须保留。
        const src = patch.aiPlanModels as Record<string, unknown> | null;
        if (src && typeof src === "object" && !Array.isArray(src)) {
          const clean: Record<string, string[]> = {};
          for (const [k, v] of Object.entries(src)) {
            if (!Array.isArray(v)) continue;
            clean[k] = v.map((x) => String(x).trim()).filter(Boolean);
          }
          this.#upsert("aiPlanModels", clean, now);
          written.push("aiPlanModels");
        }
      }
      if (patch.aiDownstream !== undefined) {
        // B43 下游模型映射：数组形状 = 整表替换（归一：id 唯一/非空、targets 去重、上限 200）；
        // 空数组 = 清除映射（回落直连匹配现状）。targets 引用通道存在性为**软校验**——不存在的
        // channelId 保留落盘（通道可能后续创建），由管理台展示警示；路由侧跳过不可用 target。
        // 非数组形状显式拒绝（B41-code P2-1 同款形状防护，防「静默清空」事故面）。
        if (!Array.isArray(patch.aiDownstream)) {
          throw new Error("aiDownstream: expected array [{id,label,targets:[{channelId,model}],enabled,sort}]");
        }
        const { clean } = normalizeDownstream(patch.aiDownstream);
        this.#upsert("aiDownstream", clean, now);
        written.push("aiDownstream");
      }
      if (patch.aiUpstream && typeof patch.aiUpstream === "object") {
        const src = patch.aiUpstream as Record<string, unknown>;
        const cur = { base: this.aiUpstream.base, key: this.aiUpstream.key, ...(this.#override.aiUpstream || {}) };
        if (src.base != null) cur.base = String(src.base).trim();
        // 「留空=不变」：key 缺省或空串均保留旧值；key 不得回显到任何响应/日志
        if (typeof src.key === "string" && src.key.trim()) cur.key = src.key.trim();
        this.#upsert("aiUpstream", cur, now);
        written.push("aiUpstream");
      }
      if (patch.smtp && typeof patch.smtp === "object") {
        // R9：SMTP 运行时配置（05 §3 表 #20）。pass 空串/缺省 = 不变；host 置空 = 整体清除（回落沙箱驱动）。
        // 与 aiUpstream.key 同红线：pass 只写不回显，审计 detail 只记键名。
        const src = patch.smtp as Record<string, unknown>;
        const cur: Record<string, unknown> = { ...(this.#override.smtp ?? this.#fileLayer.smtp ?? {}) };
        const host = String(src.host ?? "").trim();
        if (!host) {
          cur.host = "";
          cur.port = 0;
          cur.secure = false;
          cur.user = "";
          cur.pass = "";
          cur.from = "";
        } else {
          cur.host = host;
          if (src.port != null) {
            const p = Math.floor(Number(src.port) || 0);
            cur.port = p >= 1 && p <= 65535 ? p : 0;
          }
          if (src.secure != null) cur.secure = Boolean(src.secure);
          if (src.user != null) cur.user = String(src.user).trim();
          if (typeof src.pass === "string" && src.pass) cur.pass = src.pass; // 空串=保留旧值
          if (src.from != null) cur.from = String(src.from).trim();
        }
        this.#upsert("smtp", cur, now);
        written.push("smtp");
      }
      if (patch.signupDomains !== undefined) {
        // §3.17 注册域名管控：整体归一后落盘（mode 枚举收敛、名单去 @/小写/去重/上限 500；
        // 非法条目剔除——dropped 计数由 admin 路由用同一纯函数复算后落审计 warn）。
        // 形状防护（B41-code P2-1）：数组/标量形状显式拒绝——此前数组会被静默归一为
        // off/空名单且 saved:true（把关策略一键清空的事故面）
        if (Array.isArray(patch.signupDomains) || typeof patch.signupDomains !== "object" || patch.signupDomains === null) {
          throw new Error("signupDomains: expected object {mode, blacklist, whitelist}");
        }
        const clean = normalizeSignupDomains(patch.signupDomains);
        this.#upsert("signupDomains", clean, now);
        written.push("signupDomains");
      }
      if (patch.loginNote !== undefined) {
        // UI1 登录页「说明」：对象形状整体替换（归一：enabled 布尔 + 文案钳制 500 字）；
        // 数组/标量形状显式拒绝（B41-code P2-1 同款形状防护）
        if (Array.isArray(patch.loginNote) || typeof patch.loginNote !== "object" || patch.loginNote === null) {
          throw new Error("loginNote: expected object {enabled, text, textEn}");
        }
        const clean = normalizeLoginNote(patch.loginNote);
        this.#upsert("loginNote", clean, now);
        written.push("loginNote");
      }
    });
    this.#loadFromDb();
    return written;
  }

  /** 单键 upsert（value 为 JSON 字符串；N-118 落库边界仅对 aiUpstream.key / smtp.pass 加密为信封） */
  #upsert(key: ConfigKey, value: unknown, now: number): void {
    const json = JSON.stringify(encryptOverlaySecrets(key, value));
    this.db
      .insert(appConfig)
      .values({ key, value: json, updatedAt: now })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: json, updatedAt: now } })
      .run();
  }
}

/** 读入 config.json（可选层；文件不存在/非法 JSON 静默用默认，02 §4.1） */
export function loadConfigFileLayer(configDir: string): Partial<RuntimeSnapshot> {
  const file = join(configDir, "config.json");
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const layer: Partial<RuntimeSnapshot> = {};
    if (raw.features && typeof raw.features === "object") layer.features = raw.features as Partial<Features>;
    if (raw.plans && typeof raw.plans === "object") layer.plans = raw.plans as RuntimeSnapshot["plans"];
    if (Array.isArray(raw.payChannels)) layer.payChannels = raw.payChannels.filter((x): x is string => typeof x === "string");
    if (Array.isArray(raw.aiModels)) layer.aiModels = raw.aiModels.filter((x): x is string => typeof x === "string");
    if (raw.aiUpstream && typeof raw.aiUpstream === "object") {
      const u = raw.aiUpstream as Record<string, unknown>;
      // 仅写显式提供的子键：未提供的子键保持 undefined，让 getter 的 admin ?? file ?? envUpstream 正确回落 env；
      // 显式写 base:"" 仍保留空串以表达「清空上游走沙箱」的显式语义。
      const up: { base?: string; key?: string } = {};
      if (u.base !== undefined) up.base = String(u.base);
      if (u.key !== undefined) up.key = String(u.key);
      layer.aiUpstream = up as RuntimeSnapshot["aiUpstream"];
    }
    if (raw.aiPlanModels && typeof raw.aiPlanModels === "object" && !Array.isArray(raw.aiPlanModels)) {
      layer.aiPlanModels = raw.aiPlanModels as Record<string, string[]>;
    }
    if (Array.isArray(raw.aiDownstream)) {
      layer.aiDownstream = raw.aiDownstream as AiDownstreamEntry[];
    }
    if (raw.smtp && typeof raw.smtp === "object") {
      layer.smtp = raw.smtp as RuntimeSnapshot["smtp"];
    }
    if (raw.signupDomains && typeof raw.signupDomains === "object") {
      layer.signupDomains = raw.signupDomains as RuntimeSnapshot["signupDomains"];
    }
    if (raw.loginNote && typeof raw.loginNote === "object") {
      layer.loginNote = raw.loginNote as LoginNoteConfig;
    }
    return layer;
  } catch {
    return {};
  }
}
