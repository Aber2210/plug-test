import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { subscriptions } from "../db/schema.js";
import { localToday } from "../lib/date.js";
import type { RuntimeConfig } from "./runtime-config.js";
import { aiUsedToday } from "./quota.js";
import { entitlementsOf, planKeyOf, usageOf } from "./entitlements.js";
import type { Entitlements } from "./features.js";

/**
 * 订阅视图（旧实现 subView 同语义，S2 接运行时配置；改造 A 增权益/用量）：
 * { plan, planName, status, periodEnd, ai:{daily,date,used,quota}, features, paymentChannels,
 *   entitlements, usage:{aiUsedToday,devicesActive,bytesUsed} }。
 * GET /api/v2/subscription、/api/v2/me/usage、legacy v1 /api/subscription 单一数据源（01 §5.3）。
 * - ai.quota 与 entitlements.aiSummariesDaily 同源（权益模型改造后为唯一权威，ai 段保留向后兼容）；
 * - features = 方案级 ∧ 全局总开关（effectiveFeatures，min 语义——R1-product P1-1）；
 * - **过期口径（统一）**：生效档走 planKeyOf（含过期门）——过期订阅 plan/planName/entitlements/
 *   features/ai.quota 全部按 free 口径下发，status="expired" 标注原订阅状态；
 *   **过期 = 按 free 执行，续费立即恢复**（R1-code P0-1，全服务同一句话）；
 * - entitlements + usage 一次拿全，插件端直接渲染看板（旧字段全部保留）。
 */
export function subView(db: Db, runtime: RuntimeConfig, userId: string, now = Date.now()): {
  plan: string;
  planName: string;
  status: string;
  periodEnd: number;
  ai: { daily: boolean; date: string; used: number; quota: number };
  features: ReturnType<RuntimeConfig["effectiveFeatures"]>;
  entitlements: Entitlements;
  usage: { aiUsedToday: number; devicesActive: number; bytesUsed: number };
  paymentChannels: string[];
} {
  const planKey = planKeyOf(db, runtime, userId, now);
  const plan = runtime.plans[planKey]!;
  const periodEnd = db.select().from(subscriptions).where(eq(subscriptions.userId, userId)).get()?.periodEnd ?? 0;
  const entitlements = entitlementsOf(runtime, planKey);
  const used = aiUsedToday(db, userId, now);
  return {
    plan: planKey,
    planName: plan.name,
    status: !periodEnd || periodEnd > now ? "active" : "expired",
    periodEnd,
    ai: { daily: true, date: localToday(now), used, quota: entitlements.aiSummariesDaily },
    features: runtime.effectiveFeatures(planKey),
    entitlements,
    usage: { ...usageOf(db, runtime, userId, now), aiUsedToday: used },
    paymentChannels: runtime.payChannels,
  };
}
