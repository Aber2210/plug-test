/**
 * 内置默认值（01 裁决 10：「保存即生效+持久化+层级覆盖」机制的第 0 层）。
 * 完整层级见 ./runtime-config.ts：内置默认 ← config.json ← app_config 表（管理台）。
 *
 * 权益模型（v5 订阅体系改造 A，2026-11；R1-product P1-1 口径收敛，2026-11-04）：
 * - 方案级权益 = **entitlements 权益五项**：aiSummariesDaily（AI 总结次数/日）、devices（设备数）、
 *   syncTabs（标签页同步）、syncReadlater（稍后读同步）、capacityBytes（云端容量字节）。
 * - 方案级 features 布尔矩阵**恢复**（R1-product P1-1：Pro 价值曾静默缩水）——
 *   plans[k].features 按 01 §1.4 口径：pro 全 true（autoOrganize/aiExport/integrations），
 *   free 三项 false；aiAssistant 双档均 true。
 * - **DEFAULT_FEATURES 语义 = admin 全局总开关**（默认全开）：生效 = 方案级值 ∧ 全局值（min）。
 *   管理台全局关闭同键 → 所有方案一并关闭（运营熔断）；全局默认不改变方案级承诺。
 * - 旧配置兼容（迁移映射，读侧完成，无 schema 变更）：
 *   旧 `aiDailyQuota` → 映射 aiSummariesDaily（仅当 entitlements.aiSummariesDaily 未显式提供时生效）。
 */

// ---------- 全局功能总开关（admin 熔断层：生效 = 方案级 ∧ 全局；默认全开 = 不干预方案级） ----------

export const DEFAULT_FEATURES = {
  aiAssistant: true,
  autoOrganize: true,
  aiExport: true,
  integrations: true,
  /** 迁移助手（扩展导入区占位，2026-11-14 用户需求）：从其它工具迁移数据的文件适配器 */
  migration: true,
} as const;

/** 显式可变类型（as const 的同态映射会继承 readonly，管理台写路径需要赋值） */
export type Features = {
  aiAssistant: boolean;
  autoOrganize: boolean;
  aiExport: boolean;
  integrations: boolean;
  migration: boolean;
};

// ---------- 权益（entitlements，方案级唯一权益形态） ----------

/** 方案权益五项（用户需求：「AI总结次数、设备数、同步（tab和稍后读）、容量大小」） */
export type Entitlements = {
  /** AI 总结次数/日（请求级计数；quota.ts 统一口径：quota < 0（如 -1）= 不限；quota === 0 = 禁用（0 次）；quota > 0 = 每日上限次数） */
  aiSummariesDaily: number;
  /** 设备数 = 活跃会话数上限（session.create 钩子执行；admin 角色豁免） */
  devices: number;
  /** 标签页同步（快照同步门控域之一） */
  syncTabs: boolean;
  /** 稍后读同步（与 syncTabs 同门控：当前快照含双域，任一 true 即放行快照同步） */
  syncReadlater: boolean;
  /** 云端容量（字节）= ai_messages content 字节 + sync snapshot 字节之和的上限 */
  capacityBytes: number;
};

export type PlanPrice = { month: number; year: number };

export type PlanDef = {
  name: string;
  price: PlanPrice;
  entitlements: Entitlements;
  /** 是否对外公开售卖：仅 publicSale === true 且非 free、计算价 amountCents > 0 的方案允许普通用户下单（A-104） */
  publicSale: boolean;
  /** 方案级功能矩阵（R1-product P1-1 恢复；01 §1.4 口径：pro 全 true / free 除 aiAssistant 外 false） */
  features: Features;
};

/** 内置方案表（价格单位：元；S2 起可被 config.json / 管理台覆盖字段） */
export const PLANS: Record<string, PlanDef> = {
  free: {
    name: "Free",
    publicSale: false,
    price: { month: 0, year: 0 },
    entitlements: {
      aiSummariesDaily: 30,
      devices: 2,
      syncTabs: false,
      syncReadlater: false,
      capacityBytes: 10 * 1024 * 1024, // 10MB
    },
    features: {
      aiAssistant: true,
      autoOrganize: false,
      aiExport: false,
      integrations: false,
      migration: false,
    },
  },
  pro: {
    name: "Pro",
    publicSale: true,
    price: { month: 9.9, year: 99 },
    entitlements: {
      aiSummariesDaily: 300,
      devices: 10,
      syncTabs: true,
      syncReadlater: true,
      capacityBytes: 1024 * 1024 * 1024, // 1GB
    },
    features: {
      aiAssistant: true,
      autoOrganize: true,
      aiExport: true,
      integrations: true,
      migration: true,
    },
  },
  // Ultra（2026-11-28）：对外高配档，20 设备 / 1000 次总结/日 / 4GB
  ultra: {
    name: "Ultra",
    publicSale: true,
    price: { month: 29.9, year: 299 },
    entitlements: {
      aiSummariesDaily: 1000,
      devices: 20,
      syncTabs: true,
      syncReadlater: true,
      capacityBytes: 4 * 1024 * 1024 * 1024,
    },
    features: {
      aiAssistant: true,
      autoOrganize: true,
      aiExport: true,
      integrations: true,
      migration: true,
    },
  },
  // Internal（2026-11-28）：内部账号专用，不对外售卖（支付渠道无此档）
  internal: {
    name: "Internal",
    publicSale: false,
    price: { month: 0, year: 0 },
    entitlements: {
      aiSummariesDaily: 100000,
      devices: 99,
      syncTabs: true,
      syncReadlater: true,
      capacityBytes: 50 * 1024 * 1024 * 1024,
    },
    features: {
      aiAssistant: true,
      autoOrganize: true,
      aiExport: true,
      integrations: true,
      migration: true,
    },
  },
};

/** 内置支付渠道（旧实现 PAY_CHANNELS 同款：展示哪些扫码渠道） */
export const DEFAULT_PAY_CHANNELS = ["wechat", "alipay"];

/** 公开方案目录（GET /api/v2/plans、/api/plans）排除的内部档键；free/pro/ultra 公开展示，admin state 不受此过滤 */
const INTERNAL_ONLY_PLAN_KEYS = new Set(["internal"]);

export function isPlanListedPublicly(planKey: string): boolean {
  return !INTERNAL_ONLY_PLAN_KEYS.has(planKey);
}

/** 普通支付订单可购买白名单判据：方案存在且显式 publicSale=true、非 free（价格 >0 由 createOrder 另校验） */
export function isPlanPubliclySellable(planKey: string, plan: PlanDef | undefined): plan is PlanDef {
  return Boolean(plan && plan.publicSale === true && planKey !== "free");
}

/** features 合并（S1 兼容导出；完整层级走 RuntimeConfig.effectiveFeatures：方案级 ∧ 全局总开关）。
 *  planFeatures 缺省键取内置方案表该档值，再与全局覆盖取交集（min 语义）。 */
export function mergeFeatures(planKey: string, globalOverride?: Partial<Features>): Features {
  const planFeatures = PLANS[planKey]?.features ?? PLANS["free"]!.features;
  const g = { ...DEFAULT_FEATURES, ...(globalOverride ?? {}) };
  return {
    aiAssistant: planFeatures.aiAssistant && g.aiAssistant,
    autoOrganize: planFeatures.autoOrganize && g.autoOrganize,
    aiExport: planFeatures.aiExport && g.aiExport,
    integrations: planFeatures.integrations && g.integrations,
    migration: planFeatures.migration && g.migration,
  };
}

/**
 * 权益覆盖合并（数字 ≥0 钳制、aiSummariesDaily 额外允许 -1=不限 / 布尔收敛；脏数据不炸）。
 * legacy 兼容：patch 携带旧 `aiDailyQuota` 且未显式提供 aiSummariesDaily 时映射后者。
 */
export function mergeEntitlements(
  base: Entitlements,
  patch: Partial<Record<keyof Entitlements | "aiDailyQuota", unknown>>,
): Entitlements {
  const out: Entitlements = { ...base };
  const num = (v: unknown, fallback: number, allowUnlimited = false): number => {
    if (typeof v !== "number" && (typeof v !== "string" || v.trim() === "")) return fallback;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && (n >= 0 || (allowUnlimited && n === -1)) ? n : fallback;
  };
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
  // 旧 aiDailyQuota → aiSummariesDaily（仅当显式权益键未提供时映射，显式键优先）
  if (out.aiSummariesDaily === base.aiSummariesDaily && patch.aiSummariesDaily === undefined && patch.aiDailyQuota !== undefined) {
    out.aiSummariesDaily = num(patch.aiDailyQuota, base.aiSummariesDaily, true);
  }
  if (patch.aiSummariesDaily !== undefined) out.aiSummariesDaily = num(patch.aiSummariesDaily, out.aiSummariesDaily, true);
  if (patch.devices !== undefined) out.devices = num(patch.devices, out.devices);
  if (patch.syncTabs !== undefined) out.syncTabs = bool(patch.syncTabs, out.syncTabs);
  if (patch.syncReadlater !== undefined) out.syncReadlater = bool(patch.syncReadlater, out.syncReadlater);
  if (patch.capacityBytes !== undefined) out.capacityBytes = num(patch.capacityBytes, out.capacityBytes);
  return out;
}
