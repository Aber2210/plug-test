import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * v2 错误协议（02 §4.2 末行）：HTTP 状态码 + `{error:{code,message}}`。
 * message 语言跟随请求头 X-Lang（zh/en，缺省 zh），并在响应头 X-Lang 回显实际使用的语言——
 * 插件端 auth.js remote() 已随界面语言下发 X-Lang（v4.18.2 既有行为），契约保持。
 * 注意：better-auth 原生端点的错误形状是其自身的 {message, code}，见 CONTRACT.md 分节说明。
 */

type Lang = "zh" | "en";

/** minimal 双语字典：code → [zh, en] */
const DICT: Record<string, readonly [string, string]> = {
  ORIGIN_FORBIDDEN: ["来源不在白名单内", "Origin not allowed"],
  HOST_FORBIDDEN: ["服务地址不被允许", "Host not allowed"],
  UNSUPPORTED_MEDIA_TYPE: ["请求体必须为 application/json", "Request body must be application/json"],
  RATE_LIMITED: ["请求过于频繁，请稍后再试", "Too many requests, please retry later"],
  INVALID_PASSWORD: ["密码至少 8 位，且需同时包含字母和数字", "Password must be at least 8 characters with letters and numbers"],
  UNAUTHORIZED: ["未登录或登录已过期", "Not signed in or session expired"],
  NOT_FOUND: ["接口不存在", "Endpoint not found"],
  INTERNAL: ["服务内部错误", "Internal server error"],
  EXTRACT_BAD_URL: ["仅支持 http(s) 链接", "Only http(s) URLs are supported"],
  EXTRACT_INTRANET: ["目标地址是内网/保留地址，已拒绝访问", "Target is an intranet/reserved address — blocked"],
  EXTRACT_INTRANET_RED: ["重定向目标是内网/保留地址，已拒绝访问", "Redirect target is an intranet/reserved address — blocked"],
  EXTRACT_FAILED: ["页面抓取失败", "Page fetch failed"],
  EXTRACT_NOT_WEB: ["目标不是网页（content-type 不符）", "Target is not a web page (content-type mismatch)"],
  BAD_ROLE: ["角色不合法", "Invalid role"],
  ACCOUNT_PENDING: ["账号待管理员审批，通过后即可使用", "Account pending approval by an administrator"],
  ACCOUNT_DISABLED: ["账号已被停用，请联系支持", "This account has been disabled, contact support"],
};

/** 未知机器码的统一人类可读兜底文案（error.code 保留原机器码供程序分支，message 不再裸回机器码） */
const UNKNOWN_CODE_MSG: readonly [string, string] = ["请求未能完成，请稍后重试", "The request could not be completed. Please try again later."];

export function langOf(req: FastifyRequest): Lang {
  return String(req.headers["x-lang"] ?? "").toLowerCase() === "en" ? "en" : "zh";
}

/** 业务错误统一出口；返回 reply 便于调用方链式返回 */
export function sendError(
  req: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: keyof typeof DICT | string,
  override?: { zh?: string; en?: string },
): FastifyReply {
  const lang = langOf(req);
  const entry = DICT[code];
  const message = override
    ? (lang === "en" ? (override.en ?? override.zh) : (override.zh ?? override.en))
    : (entry ? (lang === "en" ? entry[1] : entry[0]) : (lang === "en" ? UNKNOWN_CODE_MSG[1] : UNKNOWN_CODE_MSG[0]));
  return reply.header("X-Lang", lang).code(status).send({ error: { code, message } });
}
