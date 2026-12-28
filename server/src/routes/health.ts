import type { FastifyInstance } from "fastify";
import type { Db } from "../db/index.js";
import { sql } from "drizzle-orm";
import { APP_VERSION } from "../config.js";
import type { RuntimeConfig } from "../services/runtime-config.js";
import { effectiveMode, modeWarnings } from "../services/mode.js";

/**
 * GET /api/v2/health —— 进程/DB/AI 上游形态（02 §4.2），公开，无鉴权，不回显任何密钥。
 * S2：上游形态读运行时配置（env ← config.json ← 管理台），改配置后即时反映；
 * pay 域只暴露驱动形态与渠道列表（不含任何凭据）。
 * 模式门控：mode=生效运行模式（env 显式 > app_config stamp > local）；warnings 仅 production 下
 * 返回（sandbox-pay = 支付驱动仍为沙箱 / smtp-missing = SMTP 未配置）。
 */
export function registerHealthRoute(
  app: FastifyInstance,
  db: Db,
  runtime: RuntimeConfig,
  payDriver: string,
  sseConnections: () => number,
  /** 可选：去重会话维度计数（sse.sessions；缺省回落连接数保持兼容） */
  sseSessions?: () => number,
): void {
  app.get("/api/v2/health", async (_req, reply) => {
    let dbOk = true;
    let journalMode = "unknown";
    try {
      db.run(sql`select 1`);
      const row = db.all<{ journal_mode?: string }>(sql`pragma journal_mode`) as { journal_mode?: string }[];
      journalMode = row[0]?.journal_mode ?? "unknown";
    } catch {
      dbOk = false;
    }
    // DB 异常时 health 仍需应答 503：模式判定失败按 local 呈现（不吞 503 语义）
    let mode: ReturnType<typeof effectiveMode> = "local";
    try {
      mode = effectiveMode(db);
    } catch {
      mode = "local";
    }
    const upstream = runtime.aiUpstream;
    const body = {
      status: dbOk ? "ok" : "degraded",
      version: APP_VERSION,
      node: process.version,
      uptimeSec: Math.floor(process.uptime()),
      time: new Date().toISOString(),
      mode,
      warnings: modeWarnings(mode, payDriver, runtime.smtpConfigured),
      db: { ok: dbOk, journalMode },
      // 上游状态：只暴露形态（是否配置、模型白名单），绝不暴露 base/key
      ai: { upstreamConfigured: Boolean(upstream.base && upstream.key), models: runtime.aiModels },
      pay: { driver: payDriver, channels: runtime.payChannels },
      // P-122：connections = 真实活跃 SSE 连接数；sessions = 按 sessionId 去重会话数（向后兼容旧字段名）
      sse: { connections: sseConnections(), sessions: sseSessions ? sseSessions() : sseConnections() },
    };
    return reply.code(dbOk ? 200 : 503).send(body);
  });
}
