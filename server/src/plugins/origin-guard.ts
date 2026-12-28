import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { sendError } from "../lib/errors.js";

/**
 * Origin/Host 白名单守卫（02 §4.3 第 1 条，P1-2 根治面）：
 * - Origin 头存在时：必须命中 Web 域白名单 / chrome-extension://<配置 id>；
 *   开发模式（NODE_ENV != production）额外放行 localhost/127.0.0.1 任意端口。
 * - Host 头：必须命中白名单域的 hostname（防 DNS rebinding）；本机 hostname 在开发模式放行。
 * - 无 Origin（curl/服务端调用/扩展 Bearer 直连）：放行，Host 校验仍然生效。
 * 命中拒绝 → 403 + {error:{code}}，双语 message。
 */

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function registerOriginGuard(app: FastifyInstance, config: AppConfig): void {
  const isDev = !config.isProd;
  const webOrigins = new Set(config.webOrigins);
  const extensionOrigins = new Set(config.extensionIds.map((id) => `chrome-extension://${id}`));
  // Host 白名单：Web 域 hostname + （开发）本机
  const allowedHosts = new Set(config.webHosts);
  if (isDev) for (const h of LOCAL_HOSTNAMES) allowedHosts.add(h);

  const originAllowed = (origin: string): boolean =>
    webOrigins.has(origin) || extensionOrigins.has(origin) ||
    (isDev && isLocalOrigin(origin));

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    // Host 校验（DNS rebinding 防护）
    const host = req.headers.host;
    if (!host || !isHostAllowed(host, allowedHosts, isDev)) {
      sendError(req, reply, 403, "HOST_FORBIDDEN");
      return reply;
    }
    // Origin 校验
    const origin = req.headers.origin;
    if (origin && !originAllowed(origin)) {
      sendError(req, reply, 403, "ORIGIN_FORBIDDEN");
      return reply;
    }
    return undefined;
  });
}

function isHostAllowed(host: string, allowedHosts: Set<string>, isDev: boolean): boolean {
  const h = host.toLowerCase();
  if (allowedHosts.has(h)) return true;
  // 带端口/IPv6 方括号的 Host：用 URL 解析 hostname（保留 [::1] 方括号、剥离端口），
  // 不能用 h.split(':')[0]（会把 '[::1]:8787' 切成 '['）
  let bare = "";
  try {
    bare = new URL(`http://${h}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (allowedHosts.has(bare)) return true;
  if (isDev && (LOCAL_HOSTNAMES.has(bare) || LOCAL_HOSTNAMES.has(bare.replace(/^\[|\]$/g, "")))) return true;
  return false;
}

function isLocalOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return LOCAL_HOSTNAMES.has(u.hostname) || u.hostname === "::1";
  } catch {
    return false;
  }
}
