import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth } from "../lib/auth-types.js";
import type { Db } from "../db/index.js";
import { deleteArticle, getArticleFreshnessMs, readArticle, readAsset, upsertArticle, verifyAssetToken } from "../services/rl-store.js";
import { sendError } from "../lib/errors.js";
import { extractPerAcc } from "../services/extract.js";

/**
 * 稍后读全文库路由（阶段 B，2026-11-15）：
 * - POST /api/v2/rl/article {url}   抓取+净化+图片重托管+入库（幂等 upsert）；返回 {url,hash,html,text,fetchedAt}
 * - GET  /api/v2/rl/article?url=    读已存全文（404 未存）；If-None-Match: <contentHash> → 304
 * - DELETE /api/v2/rl/article?url=  条目删除时清理（扩展 readlater.remove 调用）
 * - GET  /api/v2/rl/asset/:id?t=    重托管图片（HMAC 签名访问，Cache-Control immutable）
 * 登录即可用（全文阅读是稍后读品类 table stakes，同 /api/v2/ai/extract 口径）；
 * POST 复用 extractPerAcc（20/min/账号）约束抓取面。
 */

export function registerRlRoutes(app: FastifyInstance, deps: {
  auth: Auth;
  db: Db;
  authSecret: string;
  baseUrl: string;
}): void {
  const { auth, db, authSecret, baseUrl } = deps;

  const withAuth = async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) {
      sendError(request, reply, 401, "UNAUTHORIZED");
      return null;
    }
    const user = session.user as { id: string; role?: string; banned?: boolean };
    if ((user.role ?? "user") === "pending") {
      sendError(request, reply, 403, "ACCOUNT_PENDING", {
        zh: "账号待管理员审批，通过后即可使用",
        en: "Account pending approval by an administrator",
      });
      return null;
    }
    if (user.banned === true) {
      sendError(request, reply, 403, "ACCOUNT_DISABLED", {
        zh: "账号已被停用，请联系支持",
        en: "This account has been disabled, contact support",
      });
      return null;
    }
    return user;
  };

  // ETag 比较兼容 W/ 弱标记、裸 hash 与逗号分隔列表；命中即返回 304 可复用缓存
  const etagMatches = (inm: string | string[] | undefined, hash: string): boolean => {
    if (!inm) return false;
    const raw = Array.isArray(inm) ? inm.join(",") : inm;
    return raw.split(",").map((s) => s.trim().replace(/^W\//, "")).some((s) => s === `"${hash}"` || s === hash || s === "*");
  };

  app.post("/api/v2/rl/article", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const body = (request.body ?? {}) as { url?: unknown };
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url || !/^https?:\/\//i.test(url)) return sendError(request, reply, 400, "EXTRACT_BAD_URL");

    // P-108 伪幂等短路：在扣限流配额与 extractPageText 之前——If-None-Match 匹配返回 304，
    // 或已存文章处于 freshness 窗口内直接返回 200 已存视图（0 次外部抓取、0 配额消耗）。
    const existing = readArticle(db, user.id, url, baseUrl);
    if (existing) {
      const inmEarly = request.headers["if-none-match"];
      if (inmEarly && etagMatches(inmEarly, existing.hash)) {
        return reply.header("ETag", `"${existing.hash}"`).code(304).send();
      }
      if (Date.now() - existing.fetchedAt < getArticleFreshnessMs()) {
        return reply.header("ETag", `"${existing.hash}"`).send(existing);
      }
    }

    // batch-01 R1-F-11 + P-106：渲染类保存权重 cost=2，单次 check(key, cost) 原子判断并扣减，
    // 消除旧两次 check 的「第一次单位白扣不退」半扣问题。
    const wait = extractPerAcc.check(`extract:${user.id}`, 2);
    if (wait != null) {
      if (typeof wait === "number" && wait > 0) reply.header("Retry-After", String(Math.max(1, Math.ceil(wait))));
      return sendError(request, reply, 429, "RATE_LIMITED", { zh: "抽取过于频繁，请稍后再试", en: "Too many extract requests — retry later" });
    }
    try {
      const article = await upsertArticle(db, user.id, url, authSecret, baseUrl, request.log);   // batch-01 R1-M-14：回落日志通道
      const inm = request.headers["if-none-match"];
      if (inm && etagMatches(inm, article.hash)) {
        return reply.header("ETag", `"${article.hash}"`).code(304).send();
      }
      return reply
        .header("ETag", `"${article.hash}"`)
        .send(article);
    } catch (e) {
      const err = e as Error & { code?: string };
      // batch-01 R1-M-15：内网策略拒绝与抓取失败不再混入 502（对齐 ai.ts 同判 403）
      if (err.code === "EXTRACT_INTRANET" || err.code === "EXTRACT_INTRANET_RED") {
        return sendError(request, reply, 403, err.code, { zh: "内网地址不在抓取范围内", en: "Intranet targets are not allowed" });
      }
      const msg = String(err.message || e);
      return sendError(request, reply, 502, "EXTRACT_FAILED", { zh: "正文抓取失败：" + msg.slice(0, 100), en: "Failed to fetch the page" });
    }
  });

  app.get("/api/v2/rl/article", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const q = request.query as { url?: string };
    const url = typeof q.url === "string" ? q.url.trim() : "";
    if (!url || !/^https?:\/\//i.test(url)) return sendError(request, reply, 400, "EXTRACT_BAD_URL");
    const article = readArticle(db, user.id, url, baseUrl);
    if (!article) return sendError(request, reply, 404, "NOT_FOUND");
    const inm = request.headers["if-none-match"];
    if (inm && etagMatches(inm, article.hash)) return reply.header("ETag", `"${article.hash}"`).code(304).send();
    return reply.header("ETag", `"${article.hash}"`).send(article);
  });

  app.delete("/api/v2/rl/article", async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await withAuth(request, reply);
    if (!user) return reply;
    const q = request.query as { url?: string };
    const url = typeof q.url === "string" ? q.url.trim() : "";
    if (!url || !/^https?:\/\//i.test(url)) return sendError(request, reply, 400, "EXTRACT_BAD_URL");
    deleteArticle(db, user.id, url);
    return reply.send({ ok: true });
  });

  app.get("/api/v2/rl/asset/:id", async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    const q = request.query as { t?: string };
    if (!id || !q.t || !verifyAssetToken(authSecret, id, q.t)) {
      return sendError(request, reply, 403, "FORBIDDEN");
    }
    const asset = readAsset(db, id);
    if (!asset) return sendError(request, reply, 404, "NOT_FOUND");
    const buf = Buffer.from(asset.data, "base64");
    return reply
      .header("Content-Type", asset.mime)
      .header("Cache-Control", `private, max-age=${90 * 86400}, immutable`)
      .send(buf);
  });
}
