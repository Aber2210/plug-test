import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendError } from "../lib/errors.js";

/**
 * Content-Type 守卫（02 §4.3 第 1 条，P1-2 根治面）：
 * 写方法（POST/PUT/PATCH）必须 application/json（含 charset 等参数亦可）；
 * 无请求体的写请求（Content-Length 缺失/为 0 且未声明 Content-Type）放行——
 * better-auth 的 /sign-out、/delete-user 等端点允许空体调用。
 */
export function registerContentTypeGuard(app: FastifyInstance): void {
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const method = req.method.toUpperCase();
    if (method !== "POST" && method !== "PUT" && method !== "PATCH") return undefined;

    const ct = req.headers["content-type"];
    const lenHeader = req.headers["content-length"];
    const contentLength = lenHeader != null ? Number(lenHeader) : NaN;
    const hasBody = Number.isFinite(contentLength) ? contentLength > 0 : Boolean(req.headers["transfer-encoding"]);

    if (!ct && !hasBody) return undefined; // 空体写请求放行
    if (!ct || !ct.toLowerCase().includes("application/json")) {
      sendError(req, reply, 415, "UNSUPPORTED_MEDIA_TYPE");
      return reply;
    }
    return undefined;
  });
}
