import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { langOf } from "../lib/errors.js";

/**
 * 分级限流（02 §4.3 第 3 条，P1-1 根治面）：
 * - 全局 300/min/IP：@fastify/rate-limit 全局桶（含 /api/v2/auth/**）。
 * - 登录 10/min/IP、注册 5/h/IP、OTP 3/10min/账号 + 60s 冷却 + 10/h/IP：
 *   better-auth 端点为通配挂载，无法用路由级配置表达，由 routes/auth.ts 在进入
 *   better-auth 前调用本文件的固定窗口桶（AuthLimiters）实现。
 * - 命中写审计（rate-limited）；429 统一 v2 错误协议 + X-Lang 双语。
 * AI 配额外 60/min/账号在 S2 随 AI 代理落地。
 */

/**
 * IPv6 地址归一到 /64 前缀作限流桶键（防攻击者轮换 IPv6 尾段微地址刷出海量桶键）；IPv4/非 IP 原样返回。
 */
export function normalizeIpForBucket(ip: string): string {
  const s = String(ip ?? "").trim().toLowerCase();
  if (!s.includes(":")) return s;
  const noZone = (s.replace(/^\[/, "").replace(/\]$/, "").split("%")[0]) || s;
  const octToV4 = (hi: number, lo: number) => `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  let work = noZone;
  // 先把尾部点分十进制 IPv4（如 ::ffff:127.0.0.1）转成两个十六进制组，避免 '127.0.0.1' 被拆进多组导致全 0
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (tail.includes(".")) {
    const oct = tail.split(".");
    if (oct.length !== 4 || !oct.every((o) => /^\d{1,3}$/.test(o) && Number(o) >= 0 && Number(o) <= 255)) return s;
    const hi = (Number(oct[0]) << 8) | Number(oct[1]);
    const lo = (Number(oct[2]) << 8) | Number(oct[3]);
    work = work.slice(0, lastColon + 1) + hi.toString(16) + ":" + lo.toString(16);
  }
  const parts = work.split("::");
  if (parts.length > 2) return s;
  const left = (parts[0] ?? "").split(":").filter(Boolean);
  const right = parts.length === 2 ? (parts[1] ?? "").split(":").filter(Boolean) : [];
  if (parts.length === 1 && left.length !== 8) return s;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (parts.length === 2 && missing < 1)) return s;
  const full = [...left, ...Array<string>(parts.length === 2 ? missing : 0).fill("0"), ...right];
  if (full.length !== 8 || full.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return s;
  const g5 = full[5] ?? "0", g6 = full[6] ?? "0", g7 = full[7] ?? "0";
  // IPv4-mapped（::ffff:x.x.x.x，含点分与十六进制两种输入形态）映射回标准 IPv4 桶键：
  // 既防止所有 IPv4 客户端在双栈监听下全被折进 0:0:0:0::/64 共用一桶，也防止同一 IPv4 用两种写法绕过同桶限流
  if (full.slice(0, 5).every((g) => parseInt(g, 16) === 0) && parseInt(g5, 16) === 0xffff) {
    return octToV4(parseInt(g6, 16), parseInt(g7, 16));
  }
  // IPv6 回环 ::1 独立桶键（不与 ::ffff / 其它 ::/64 保留段混淆）
  if (full.slice(0, 7).every((g) => parseInt(g, 16) === 0) && parseInt(g7, 16) === 1) return "::1";
  return `${full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** 构造按 IP 限流的桶键（IPv6 自动归一 /64） */
export function ipBucketKey(prefix: string, ip: string): string {
  return `${prefix}${normalizeIpForBucket(ip)}`;
}

/**
 * 固定窗口桶（进程内；单实例部署下与 @fastify/rate-limit 内存桶同口径）。
 * P-106 加固：
 * - 惰性 sweep（每 64 次 check 清理一次过期键，不用常驻 ref timer 阻碍进程退出）；
 * - maxEntries 硬上界（默认 50,000）：新键插入前若仍满，绝不淘汰未过期老桶（防绕过），直接拒绝新键 429；
 * - check(key, cost = 1) 单次原子判断并扣减 cost：cur.count + cost <= max 才累加，超限不扣减不退半单。
 */
export class FixedWindowLimiter {
  #hits = new Map<string, { windowStart: number; count: number }>();
  #calls = 0;
  readonly #maxEntries: number;

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
    opts?: { maxEntries?: number } | number,
  ) {
    const m = typeof opts === "number" ? opts : opts?.maxEntries;
    this.#maxEntries = m && Number.isFinite(m) && m > 0 ? Math.floor(m) : 50_000;
  }

  /** 当前 Map 内键数（只读诊断/测试统计用；恒 ≤ maxEntries） */
  get size(): number {
    return this.#hits.size;
  }

  #sweepExpired(now: number): void {
    for (const [k, v] of this.#hits) {
      if (now - v.windowStart >= this.windowMs) this.#hits.delete(k);
    }
  }

  /** 返回 null = 放行并已扣减 cost；返回数字 = 需等待的秒数（429 用，未扣减）。命中不重置窗口起点（429 不顺延冷却）。 */
  check(key: string, cost = 1, now = Date.now()): number | null {
    const c = Number.isFinite(cost) && cost > 0 ? cost : 1;
    this.#calls += 1;
    if (this.#calls % 64 === 0) this.#sweepExpired(now);

    let cur = this.#hits.get(key);
    if (cur && now - cur.windowStart >= this.windowMs) {
      this.#hits.delete(key);
      cur = undefined;
    }
    if (!cur) {
      if (c > this.max) return Math.max(1, Math.ceil(this.windowMs / 1000));
      if (this.#hits.size >= this.#maxEntries) {
        this.#sweepExpired(now);
        if (this.#hits.size >= this.#maxEntries) {
          return Math.max(1, Math.ceil(this.windowMs / 1000));
        }
      }
      this.#hits.set(key, { windowStart: now, count: c });
      return null;
    }
    if (cur.count + c > this.max) {
      return Math.max(1, Math.ceil((cur.windowStart + this.windowMs - now) / 1000));
    }
    cur.count += c;
    return null;
  }
}

/** 限流桶集合（auth 通配路由内部使用，键 = 端点类型 + 主体） */
export class AuthLimiters {
  loginPerIp = new FixedWindowLimiter(60_000, 10);
  registerPerIp = new FixedWindowLimiter(3_600_000, 5);
  otpPerAccount = new FixedWindowLimiter(600_000, 3);
  otpPerIp = new FixedWindowLimiter(3_600_000, 10);
  /** 同一账号两次发码最小间隔（01 P0-1：1 分钟内第 2 次请求验证码 → 429） */
  otpResendCooldown: FixedWindowLimiter;

  constructor(otpResendCooldownSeconds: number) {
    this.otpResendCooldown = new FixedWindowLimiter(otpResendCooldownSeconds * 1000, 1);
  }
}

const MSG = {
  zh: "请求过于频繁，请稍后再试",
  en: "Too many requests, please retry later",
} as const;

/** 全局桶：MOOX_GLOBAL_RATE_LIMIT_MAX（默认 300）/min/IP；429 统一 v2 错误协议（onSend 仅重写 payload 与响应头） */
export async function registerGlobalRateLimit(app: FastifyInstance, logger: FastifyBaseLogger, max = 300): Promise<void> {
  await app.register(rateLimit, {
    global: true,
    max,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => normalizeIpForBucket(req.ip), // IPv6 /64 归一，防轮换尾段绕过全局桶
    // context.after 类型为 string（@fastify/rate-limit errorResponseBuilderContext）
    errorResponseBuilder: (req: FastifyRequest, context: { after?: string | number }) => {
      logger.warn({ ip: req.ip, url: req.url }, "全局限流命中");
      return { statusCode: 429, retryAfter: Number(context.after ?? 0) };
    },
  });

  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode !== 429) return payload;
    // 只重写 @fastify/rate-limit 自身产出的 429（payload 带 retryAfter 字段）；
    // 业务侧 429（AI 配额 AI_QUOTA_EXCEEDED、自定义桶 v2 形状）保持原样，绝不覆写
    if (typeof payload !== "string" || !payload.includes('"retryAfter"')) return payload;
    const lang = langOf(req);
    let retryAfter = 0;
    if (typeof payload === "string") {
      try {
        const b = JSON.parse(payload) as { retryAfter?: number };
        retryAfter = Number(b.retryAfter ?? 0);
      } catch {
        /* 忽略 */
      }
    }
    if (retryAfter > 0) reply.header("Retry-After", String(Math.ceil(retryAfter)));
    reply.header("X-Lang", lang);
    return JSON.stringify({ error: { code: "RATE_LIMITED", message: MSG[lang] } });
  });
}
