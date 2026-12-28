import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Auth, MooxUserFields } from "../lib/auth-types.js";

/**
 * Web 页面路由守卫与角色分流（05 §4 R11 / U-101 / A-102）：
 * - /login      公开（密码/OTP/注册/找回；web/login/index.html）
 * - /console/*  服务端守卫：无会话 → 302 /login?next=<原URL>；pending/banned → 专属引导页；
 *               已登录非 admin → 200 控制台壳（壳内 render403，consolePath = MOOX_CONSOLE_PATH）；admin → 控制台壳
 * - /account /app /assistant 登录墙（不限 admin）：无会话 → 302 /login?next=<原URL>；
 *               pending/banned → 专属引导页；已审批用户 → 对应托管页
 * - /ai、/ai/*  旧书签 302 兼容重定向 → /assistant（登录墙由 /assistant 自身处理）
 * - /admin      旧书签 302 → consolePath（consolePath !== '/admin' 时）
 * - /           D1 门户下线：未登录 302 /login（不塞 next=/console）、已登录 admin → consolePath、普通用户 → /account
 * 鉴权与 /api/v2/admin/* 同源（better-auth getSession，cookie + Bearer 双通道）；
 * 守卫在服务端执行（页面不可绕过），API 侧 401/403 协议不受影响。
 * 注意：门控页与占位页均不内联脚本/样式（CSP scriptSrc/styleSrc 'self' 硬约束），无任何密钥。
 */

const PAGE_CSS_LINK = `<link rel="stylesheet" href="/web/tokens.css">`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** pending / banned 页面专属引导壳：挂载 common.js（读 body data-* 渲染双语引导卡，CSP 兼容） */
function accountGateHtml(kind: "pending" | "disabled", email: string, target: string): string {
  const title = kind === "pending" ? "账号待管理员审核 · Moox" : "账号已停用 · Moox";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${PAGE_CSS_LINK}
<link rel="stylesheet" href="/web/app.css">
<link rel="stylesheet" href="/web/login/login.css">
</head>
<body data-moox-gate="${kind}" data-moox-email="${escapeHtml(email)}" data-moox-target="${escapeHtml(target)}">
<main class="wrap wrap-narrow login-wrap" id="gate-main"></main>
<noscript><p>请启用 JavaScript 以加载账号状态视图 / Enable JavaScript to load the account status view.</p></noscript>
<script type="module" src="/web/common.js"></script>
</body>
</html>`;
}

/** /login 占位页（web/login/index.html 缺失时兜底） */
const LOGIN_PLACEHOLDER = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Moox 登录</title>
${PAGE_CSS_LINK}
</head>
<body>
<main>
  <h1>Moox 登录</h1>
  <p>登录页资源未找到。可访问公开健康检查：</p>
  <ul>
    <li><a href="/api/v2/health">服务状态 / 健康检查</a></li>
  </ul>
</main>
</body>
</html>`;

/** 已登录非 admin 的兜底 403 页（web/console/index.html 缺失时；链接全部指向真实可达路由） */
const FORBIDDEN_SHELL = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>403 · Moox 控制台</title>
${PAGE_CSS_LINK}
</head>
<body>
<main>
  <h1>当前账号不是管理员</h1>
  <p>控制台仅对管理员（admin 角色）开放。你可以：</p>
  <ul>
    <li><a href="/app">进入工作台</a></li>
    <li><a href="/account">进入用户中心</a></li>
    <li><a href="/login">使用其他账号登录</a></li>
  </ul>
  <section lang="en">
    <h2>This account is not an administrator</h2>
    <p>The console is restricted to admin accounts. Go to <a href="/app">Workspace</a> or <a href="/account">Account</a>, or <a href="/login">sign in with another account</a>.</p>
  </section>
</main>
</body>
</html>`;

/** admin 占位壳（web/console/index.html 缺失时） */
const CONSOLE_PLACEHOLDER = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Moox 控制台</title>
${PAGE_CSS_LINK}
</head>
<body>
<main>
  <h1>Moox 控制台</h1>
  <p>控制台页面资源未找到。当前可使用：</p>
  <ul>
    <li><a href="/account">用户中心</a></li>
    <li><a href="/api/v2/health">服务状态 / 健康检查</a></li>
  </ul>
</main>
</body>
</html>`;

/** /account 占位页（web/account/index.html 缺失时兜底） */
const ACCOUNT_PLACEHOLDER = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>用户中心 · Moox</title>
${PAGE_CSS_LINK}
</head>
<body>
<main>
  <h1>用户中心</h1>
  <p>用户中心页面资源未找到。当前可使用：</p>
  <ul>
    <li><a href="/app">工作台</a></li>
    <li><a href="/api/v2/health">服务状态 / 健康检查</a></li>
  </ul>
</main>
</body>
</html>`;

/** /app 占位页（web/app/index.html 缺失时兜底；无内联脚本/样式，维持 CSP 硬约束） */
const APP_PLACEHOLDER = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>工作台 · Moox</title>
${PAGE_CSS_LINK}
</head>
<body>
<main>
  <h1>Moox 工作台</h1>
  <p>清单与稍后读的 Web 管理页将随后续前端波次上线。当前可使用：</p>
  <ul>
    <li><a href="/account">用户中心</a></li>
  </ul>
</main>
</body>
</html>`;

export function registerConsolePages(app: FastifyInstance, deps: {
    assetVer: string;
  auth: Auth;
  /** 静态资源目录（index.ts resolveWebDir 结果；null = 未找到 web 目录） */
  webDir: string | null;
  /** 管理台页面路径（MOOX_CONSOLE_PATH；默认 /console，改名后旧路径不注册 = 404） */
  consolePath?: string;
}): void {
  const { auth, webDir, assetVer } = deps;
  const consolePath = deps.consolePath ?? "/console";

  /** 会话探测（cookie/Bearer 双通道）→ user 或 null（不发送任何响应） */
  const probe = async (request: FastifyRequest): Promise<MooxUserFields | null> => {
    const s = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    return s ? (s.user as MooxUserFields) : null;
  };

  const loginUrl = (next: string): string => `/login?next=${encodeURIComponent(next)}`;

  const gateKindOf = (u: MooxUserFields): "pending" | "disabled" | null => {
    if (u.banned === true || u.role === "banned") return "disabled";
    if (u.role === "pending") return "pending";
    return null;
  };
  const safePageTarget = (url: string): string =>
    url.startsWith("/") && !url.startsWith("//") && !url.includes("\\") ? url : "";
  const serveAccountGate = (reply: FastifyReply, kind: "pending" | "disabled", email: string, target: string): FastifyReply => {
    const html = accountGateHtml(kind, email, target).replaceAll("/web/", `/web/${assetVer}/`);
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").code(200).send(html);
  };

  /** 托管 HTML 文件（存在时）；返回 false 表示未命中 */
  // HTML 入口恒 no-cache + 注入当前部署戳（B42：/web/v-<stamp>/ 资源命名空间）
  const withVer = (html: string): string => html.replaceAll("/web/", `/web/${assetVer}/`);
  const serveWebFile = (reply: FastifyReply, file: string): boolean => {
    if (!webDir || !existsSync(file)) return false;
    const html = readFileSync(file, "utf8").replaceAll("/web/", `/web/${assetVer}/`);
    void reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").send(html);
    return true;
  };

  // ---- /login：公开（无守卫；前端波次接管 web/login/index.html） ----
  app.get("/login", async (_request: FastifyRequest, reply: FastifyReply) => {
    if (serveWebFile(reply, join(webDir ?? "", "login", "index.html"))) return reply;
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").send(withVer(LOGIN_PLACEHOLDER));
  });

  // ---- /ai、/ai/* 旧书签 302 → /assistant（已登录未登录一致跳 /assistant，由其登录墙处理） ----
  app.get("/ai", async (_request: FastifyRequest, reply: FastifyReply) => reply.redirect("/assistant", 302));
  app.get("/ai/*", async (_request: FastifyRequest, reply: FastifyReply) => reply.redirect("/assistant", 302));

  // ---- /admin 旧书签 302 → consolePath（避免与自定义 MOOX_CONSOLE_PATH 冲突） ----
  if (consolePath !== "/admin") {
    app.get("/admin", async (_request: FastifyRequest, reply: FastifyReply) => reply.redirect(consolePath, 302));
  }

  // ---- /console/*：服务端登录墙（未登录 302；pending/banned 专属引导；非 admin 壳内 403；admin 壳页托管） ----
  const consoleHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await probe(request);
    if (!u) {
      // 302 → /login?next=<原路径含查询>；登录成功后由前端回跳
      return reply.redirect(loginUrl(request.url), 302);
    }
    const gate = gateKindOf(u);
    if (gate) return serveAccountGate(reply, gate, u.email, safePageTarget(request.url));
    if ((u.role ?? "user") !== "admin") {
      // 已登录非 admin：200 托管同一控制台壳，由 shell.js render403 渲染壳内 403 页
      //（05 §2.8：403 是壳内视图而非独立裸页——过渡期 FORBIDDEN_SHELL 无样式已废止）
      if (serveWebFile(reply, join(webDir ?? "", "console", "index.html"))) return reply;
      return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").code(200).send(withVer(FORBIDDEN_SHELL));
    }
    if (serveWebFile(reply, join(webDir ?? "", "console", "index.html"))) return reply;
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").send(withVer(CONSOLE_PLACEHOLDER));
  };
  app.get(consolePath, consoleHandler);
  app.get(consolePath + "/*", consoleHandler);

  // ---- /account：Web 用户中心登录墙（登录即可用，不限 admin；区别于 /console 的 403 壳语义） ----
  // 未登录 → 302 /login?next=<原URL>；已登录（含非 admin）→ 200 托管 web/account/index.html。
  // /account/* 任意子路径同样处理（保持独立于 403 壳逻辑，页面不进控制台壳）。
  const accountHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await probe(request);
    if (!u) {
      return reply.redirect(loginUrl(request.url), 302);
    }
    const gate = gateKindOf(u);
    if (gate) return serveAccountGate(reply, gate, u.email, safePageTarget(request.url));
    if (serveWebFile(reply, join(webDir ?? "", "account", "index.html"))) return reply;
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").code(200).send(withVer(ACCOUNT_PLACEHOLDER));
  };
  app.get("/account", accountHandler);
  app.get("/account/*", accountHandler);

  // ---- /app：Web 工作台（清单 + 稍后读，云快照契约消费；登录即可用，不限 admin） ----
  // 未登录 → 302 /login?next=<原URL>；已登录 → 200 托管 web/app/index.html（数据层见 app.js）。
  const appHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await probe(request);
    if (!u) {
      return reply.redirect(loginUrl(request.url), 302);
    }
    const gate = gateKindOf(u);
    if (gate) return serveAccountGate(reply, gate, u.email, safePageTarget(request.url));
    if (serveWebFile(reply, join(webDir ?? "", "app", "index.html"))) return reply;
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").code(200).send(withVer(APP_PLACEHOLDER));
  };
  app.get("/app", appHandler);
  app.get("/app/*", appHandler);

  // ---- /assistant：Web 端 AI 助手（客户端页面，登录即可用，不限 admin） ----
  // 页面由 Web 客户端自己实现（复用 shared/views/chat），服务端只托管静态文件与 API。
  const assistantHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const u = await probe(request);
    if (!u) return reply.redirect(loginUrl(request.url), 302);
    const gate = gateKindOf(u);
    if (gate) return serveAccountGate(reply, gate, u.email, safePageTarget(request.url));
    if (serveWebFile(reply, join(webDir ?? "", "assistant", "index.html"))) return reply;
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").code(200).send(withVer(APP_PLACEHOLDER));
  };
  app.get("/assistant", assistantHandler);
  app.get("/assistant/*", assistantHandler);

  // ---- /sw.js + /manifest.webmanifest：PWA 资产（公开；SW 本体恒 no-cache 保更新） ----
  app.get("/sw.js", async (_request: FastifyRequest, reply: FastifyReply) => {
    if (webDir && existsSync(join(webDir, "sw.js"))) {
      return reply.type("application/javascript; charset=utf-8").header("Cache-Control", "no-cache")
        .send(readFileSync(join(webDir, "sw.js"), "utf8").replaceAll("__MOOX_SW_VER__", assetVer));
    }
    return reply.code(404).send("// sw.js missing");
  });
  app.get("/manifest.webmanifest", async (_request: FastifyRequest, reply: FastifyReply) => {
    if (webDir && existsSync(join(webDir, "app", "manifest.webmanifest"))) {
      return reply.type("application/manifest+json; charset=utf-8").header("Cache-Control", "no-cache")
        .send(readFileSync(join(webDir, "app", "manifest.webmanifest"), "utf8"));
    }
    return reply.code(404).send("{}");
  });

  // ---- /：D1 门户下线 → 按登录态重定向（未登录→/login，admin→consolePath，普通用户→/account） ----
  app.get("/", async (_request: FastifyRequest, reply: FastifyReply) => {
    const u = await probe(_request);
    if (!u) return reply.redirect("/login", 302);
    return reply.redirect((u.role ?? "user") === "admin" ? consolePath : "/account", 302);
  });
}
