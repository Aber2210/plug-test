import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendError } from "../lib/errors.js";

/**
 * N-120 非 auth 空体 POST 精确白名单（pathname 精确匹配，不含 query）。
 * 全量 grep 结果（smoke.mjs / xcheck.mjs / server/src/web / js）：
 * - smoke 与 xcheck 中不带 body 的 POST 仅 `/api/v2/auth/sign-out`（已由 `/api/v2/auth/` 前缀覆盖）；
 * - xcheck「无 Origin POST → 200」测试路径为 `/api/v2/auth/sign-in/email`（带 JSON body，且属 auth 前缀）；
 * - Web/扩展业务写请求（orders/sync/rl/article/pay sandbox complete 等）均携带 JSON body + Content-Type，
 *   或可用显式自定义头 `x-moox-csrf: 1` 声明非浏览器跨站表单语义。当前无额外非 auth 空体 POST 端点需要豁免。
 */
const ALLOW_EMPTY_POST_PATHS: ReadonlySet<string> = new Set<string>([]);

/**
 * Content-Type 守卫（02 §4.3 第 1 条，P1-2 根治面；N-120 收敛空体豁免）：
 * 写方法（POST/PUT/PATCH）非空体必须 application/json（含 charset 等参数亦可）；
 * 空体（!ct && !hasBody）仅放行：`/api/v2/auth/` 前缀路径（better-auth SDK 空体端点如 sign-out）、
 * 带自定义头 `x-moox-csrf: 1` 的请求、或 ALLOW_EMPTY_POST_PATHS 精确白名单，其余空体 POST 返回 415；
 * DELETE 携带非空 body（hasBody）时也要求 application/json（无体 DELETE 维持放行）。
 */
export function registerContentTypeGuard(app: FastifyInstance): void {
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const method = req.method.toUpperCase();
    if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") return undefined;

    const ct = req.headers["content-type"];
    const lenHeader = req.headers["content-length"];
    const contentLength = lenHeader != null ? Number(lenHeader) : NaN;
    const hasBody = Number.isFinite(contentLength) ? contentLength > 0 : Boolean(req.headers["transfer-encoding"]);

    if (method === "DELETE") {
      if (hasBody && (!ct || !ct.toLowerCase().includes("application/json"))) {
        sendError(req, reply, 415, "UNSUPPORTED_MEDIA_TYPE");
        return reply;
      }
      return undefined;
    }

    if (!ct && !hasBody) {
      const pathname = (req.url ?? "").split("?")[0] ?? "";
      const csrfHeader = req.headers["x-moox-csrf"];
      const csrfOk = (Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader) === "1";
      if (pathname.startsWith("/api/v2/auth/") || csrfOk || ALLOW_EMPTY_POST_PATHS.has(pathname)) return undefined;
      sendError(req, reply, 415, "UNSUPPORTED_MEDIA_TYPE");
      return reply;
    }
    if (!ct || !ct.toLowerCase().includes("application/json")) {
      sendError(req, reply, 415, "UNSUPPORTED_MEDIA_TYPE");
      return reply;
    }
    return undefined;
  });
}
