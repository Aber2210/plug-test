import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { session } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { sseHead } from "../services/sse-hub.js";
import { sseHub, requireUser } from "../services/hub-instance.js";

/**
 * GET /api/v2/events —— SSE（旧契约 hello/ping 保留，事件带 domain；交付 7）。
 * 吊销联动机制（写明，00 安全红线）：
 *   主路径 = better-auth databaseHooks.session.delete.after → sseHub.closeBySession()
 *   （sign-out / revoke-session(s) / 改密吊销其余 / 找回吊销全部 / 注销级联全部命中）；
 *   兜底 = 每条连接每 60s 复查会话行存在性，消失即关闭（见 services/sse-hub.ts）。
 */
export function registerEventsRoute(app: FastifyInstance, deps: { auth: Auth; db: Db }): void {
  const { auth, db } = deps;

  app.get("/api/v2/events", async (request: FastifyRequest, reply: FastifyReply) => {
    // requireUser：登录 + 停用（banned）检查——停用用户拒绝新建 SSE 连接（403）
    const user = await requireUser(request, reply, auth);
    if (!user) return reply;
    const authSession = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    reply.hijack();
    sseHead(reply);
    // hello 帧（旧契约：connectSyncEvents 解析 event 字段；无 domain → 按 snapshot 兼容）
    reply.raw.write(`data: ${JSON.stringify({ event: "hello", version: 1 })}\n\n`);
    const sessionId = authSession?.session.id ?? "";
    sseHub.attach(reply, user.id, sessionId, () => {
      // 兜底复查：会话行存在性（吊销/改密/注销即删除行）
      return db.select({ id: session.id }).from(session).where(eq(session.id, sessionId)).get() != null;
    });
    return reply;
  });
}
