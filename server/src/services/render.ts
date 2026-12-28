import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isPrivateHost } from "./extract.js";

/**
 * 服务端无头渲染（渲染方案②，2026-11-16）：SPA 页静态抓取只有加载壳——用本机已装的
 * Edge/Chrome 以 --headless=new 启动，CDP 直驱导航→等 load+稳定窗→取渲染后 outerHTML。
 * 设计约束：
 *  · 复用系统浏览器（MOOX_RENDER_BROWSER 可覆盖路径；自动探测常见安装位）——不下载
 *    Playwright/Chromium；探测不到即渲染不可用，调用方回落静态提取
 *  · 并发：每调用方（userId）并发 1（batch-01 R1-M-11：全局单锁可被单用户独占饿死他人）
 *  · CDP 通道：--remote-debugging-pipe（fd3/fd4 stdio 管道，JSON+\0 分帧）——无监听端口、
 *    无鉴权面（batch-01 R1-M-04：原固定 40 端口渲染窗口内可被本机任意进程无鉴权接管）
 *  · SSRF：初始+重定向最终 URL 双复核 + Fetch.enable 请求级过滤（batch-01 R1-M-02：
 *    页面 JS 对内网的子请求一律 failRequest，响应不再可能写进 DOM 回读）
 *  · 全局预算 RENDER_BUDGET_MS（batch-01 R1-M-06：原"15s 总超时"实为逐段超时叠加，
 *    黑洞端口实测挂 308s 且 inFlight 全局占死）
 *  · 临时 user-data-dir 等待进程退出后删除，失败登记延迟清扫（batch-01 R1-M-09：win32
 *    句柄竞态导致 100% 残留、844MB 实测）
 *  · 边界：无用户 cookie，登录态页渲染出来仍是登录页——登录内容靠扩展端本地隐藏标签渲染
 */

const RENDER_SETTLE_MS = 3000;
const RENDER_BUDGET_MS = 20000;      // 全局预算：覆盖轮询握手+导航+稳定窗+取 DOM 的总时长
const RENDER_DOM_CAP = 3_000_000;    // 渲染 DOM 序列化长度上限（恶意超大页快速失败）

/** rmSync 失败的临时目录（win32 句柄竞态）：下次渲染的 finally 重试清扫 */
const pendingCleanup: string[] = [];

/** per-caller 并发记账（batch-01 R1-M-11）：键=调用方标识（userId） */
const inFlightByCaller = new Map<string, number>();

/** 浏览器可执行文件探测：env 覆盖 → 常见安装位。
 * batch-01 R1-M-10：env 显式配置但路径不存在 → 禁用渲染 + 告警（原实现静默回落自动探测，
 * "假路径停用渲染"的运维开关失效、部署者预期被无声替换）。 */
export function detectBrowserPath(env: NodeJS.ProcessEnv): string {
  const fromEnv = String(env.MOOX_RENDER_BROWSER || "").trim();
  if (fromEnv) {
    if (existsSync(fromEnv)) return fromEnv;
    console.warn(`[moox-render] MOOX_RENDER_BROWSER="${fromEnv}" 不存在——渲染增强已禁用（显式配置优先，不回落自动探测）`);
    return "";
  }
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge", "/snap/bin/chromium"];
  return candidates.find((p) => existsSync(p)) || "";
}

export function isRenderAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(detectBrowserPath(env));
}

class RenderError extends Error {}

/** CDP over stdio pipe（--remote-debugging-pipe）：fd3 写入浏览器、fd4 读取，消息 = JSON + NUL。
 * 与 Puppeteer pipe:true 同机制；无网络端口、无 /json/list 泄露面。 */
class CdpPipe {
  private buf = Buffer.alloc(0);
  private listeners = new Set<(m: Record<string, unknown>) => void>();
  private tx: { write: (b: Buffer) => void } | null = null;

  constructor(child: ChildProcess) {
    const tx = child.stdio[3] as NodeJS.WritableStream | null;
    const rx = child.stdio[4] as NodeJS.ReadableStream | null;
    if (!tx || !rx) throw new RenderError("stdio pipe unavailable");
    this.tx = tx as unknown as { write: (b: Buffer) => void };
    // batch-01 R1-M-07 同族：浏览器死后写入触发异步 EPIPE——stdio Socket 的 error 事件
    // 必须有监听器，否则 uncaughtException 崩整个服务进程；上层由 exit/startupError 兜底。
    (tx as unknown as NodeJS.ReadableStream).on("error", () => {});
    rx.on("error", () => {});
    rx.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      let i = this.buf.indexOf(0);
      while (i !== -1) {
        const line = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 1);
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          for (const fn of this.listeners) fn(m);
        } catch { /* 非 JSON 帧忽略 */ }
        i = this.buf.indexOf(0);
      }
    });
  }

  send(msg: Record<string, unknown>): void {
    this.tx!.write(Buffer.concat([Buffer.from(JSON.stringify(msg)), Buffer.from([0])]));
  }

  onMessage(fn: (m: Record<string, unknown>) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

/** CDP 消息等待器：按 method 匹配（flatten 模式带 sessionId） */
function onceEvent(conn: CdpPipe, method: string, timeoutMs: number, sessionId?: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let offFn: () => void = () => {};
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; offFn(); reject(new RenderError(`timeout: ${method}`)); } }, timeoutMs);
    const onMsg = (m: Record<string, unknown>) => {
      if (m.method !== method) return;
      if (sessionId && m.sessionId !== sessionId) return;
      if (!settled) { settled = true; clearTimeout(timer); offFn(); resolve((m.params ?? {}) as Record<string, unknown>); }
    };
    offFn = conn.onMessage(onMsg);
  });
}

function sendAndWait(conn: CdpPipe, id: number, method: string, params: Record<string, unknown>, sessionId?: string, timeoutMs = RENDER_BUDGET_MS): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let offFn: () => void = () => {};
    const timer = setTimeout(() => { offFn(); reject(new RenderError(`timeout: ${method}`)); }, timeoutMs);
    const onMsg = (m: Record<string, unknown>) => {
      if (m.id !== id) return;                     // batch-01 R1-M-18：无关帧/坏帧不拒绝当前等待（对齐 onceEvent 忽略语义）
      clearTimeout(timer);
      offFn();
      if (m.error) reject(new RenderError(`${method}: ${String((m.error as { message?: string }).message ?? "error")}`));
      else resolve((m.result ?? {}) as Record<string, unknown>);
    };
    offFn = conn.onMessage(onMsg);
    try {
      conn.send(sessionId ? { id, method, params, sessionId } : { id, method, params });
    } catch (e) { clearTimeout(timer); offFn(); reject(new RenderError(`${method}: ${String((e as Error).message || e)}`)); }
  });
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* 兜底 kill */ }
  }
  try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
}

/**
 * 渲染页面 → 渲染后 outerHTML。失败抛 RenderError（调用方回落静态提取）。
 * 并发：每调用方并发 1，忙时抛忙错误（调用方回落，不排队——渲染是尽力而为的增强）。
 */
export async function renderPage(browserPath: string, url: string, callerId = "default"): Promise<{ html: string; finalUrl: string }> {
  const n = inFlightByCaller.get(callerId) ?? 0;
  if (n >= 1) throw new RenderError("renderer busy");
  // SSRF 防线（默认拒绝内网）。MOOX_RENDER_ALLOW_PRIVATE=1 仅为本地端到端测试逃生口
  // （夹具 SPA 服务器跑在 127.0.0.1）——生产严禁设置；batch-01 R1-M-08 后该开关仅影响
  // 渲染路径（静态提取闸门不再透传，见 rl-store.ts）。
  const allowPrivate = process.env.MOOX_RENDER_ALLOW_PRIVATE === "1";
  let target: URL;
  try { target = new URL(url); } catch { throw new RenderError("bad url"); }   // batch-01 R1-M-18：TypeError 收敛为 RenderError
  if (isPrivateHost(target.hostname) && !allowPrivate) throw new RenderError("intranet target");

  // 渲染进程隔离（A-126）：非 root 默认保留 Chrome 沙箱（不加 --no-sandbox）；
  // root 默认拒绝启动渲染，防止无沙箱/渲染器漏洞直达容器 root（Docker 镜像已 USER node）。
  // 显式测试逃生口（仅限隔离本地测试）：MOOX_RENDER_NO_SANDBOX=1 在非 root 下追加 --no-sandbox；
  // 容器内确需 root 渲染时须显式 MOOX_RENDER_ALLOW_ROOT=1（同时追加 --no-sandbox 并告警）。
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const allowRoot = process.env.MOOX_RENDER_ALLOW_ROOT === "1";
  if (isRoot && !allowRoot) {
    throw new RenderError("refusing to launch browser as root: run as non-root user (recommended) or set MOOX_RENDER_ALLOW_ROOT=1 explicitly for isolated test environments");
  }
  const extraFlags: string[] = [];
  if (isRoot && allowRoot) {
    extraFlags.push("--no-sandbox");
    console.warn("[moox-render] MOOX_RENDER_ALLOW_ROOT=1：以 root + --no-sandbox 运行浏览器，仅限隔离测试环境，严禁生产使用");
  } else if (process.env.MOOX_RENDER_NO_SANDBOX === "1") {
    extraFlags.push("--no-sandbox");
    console.warn("[moox-render] MOOX_RENDER_NO_SANDBOX=1：已显式追加 --no-sandbox（仅限受限容器/本地测试逃生口，非默认）");
  }

  inFlightByCaller.set(callerId, n + 1);
  let child: ChildProcess | null = null;
  let profileDir: string | null = null;
  const deadline = Date.now() + RENDER_BUDGET_MS;   // batch-01 R1-M-06：全局预算，各段超时取剩余
  const remaining = () => Math.max(250, deadline - Date.now());
  let offFetch: (() => void) | null = null;
  try {
    profileDir = mkdtempSync(`${tmpdir()}/moox-render-`);
    let startupError: Error | null = null;          // batch-01 R1-M-07：spawn 失败必须可见（ENOENT 无监听会崩整个进程）
    try {
      child = spawn(browserPath, [
        "--headless=new",
        "--remote-debugging-pipe",                  // batch-01 R1-M-04：无监听端口（原 39000-39039 可被本机任意进程接管）
        `--user-data-dir=${profileDir}`,
        // batch-01 R1-F-16/F-19：MOOX_RENDER_HOST_RESOLVER_RULES 透传（如 "MAP fixture.test 127.0.0.1"）
        // ——公网形态域名的本地端到端夹具必需（静态提取闸门已对内网 hostname 恒关）；
        // 生产不设置该变量，行为与之前完全一致。
        ...(process.env.MOOX_RENDER_HOST_RESOLVER_RULES ? ["--host-resolver-rules=" + process.env.MOOX_RENDER_HOST_RESOLVER_RULES] : []),
        "--no-first-run", "--no-default-browser-check", "--disable-extensions",
        "--disable-gpu", ...extraFlags, "--window-size=1280,900",
        "about:blank",
      ], { stdio: ["pipe", "ignore", "ignore", "pipe", "pipe"] });
    } catch (e) { throw new RenderError(`browser spawn failed: ${String((e as Error).message || e)}`); }
    child.on("error", (e) => { startupError = e; });

    // CDP 握手：浏览器启动需时，预算内重试直到首个响应（无端口轮询——pipe 无 /json/version）
    let conn: CdpPipe | null = null;
    let handshakeId = 1;
    for (;;) {
      if (startupError) throw new RenderError(`browser spawn failed: ${(startupError as Error).message}`);
      if (child.exitCode != null) throw new RenderError("browser exited at startup");
      if (Date.now() >= deadline - 1000) throw new RenderError("devtools pipe not ready");
      try {
        conn = conn ?? new CdpPipe(child);
        await sendAndWait(conn, handshakeId, "Target.getTargets", {}, undefined, Math.min(remaining(), 2000));
        break;
      } catch { await sleep(200); }
    }

    const msgId = { n: handshakeId + 1 };
    const nextId = () => msgId.n++;
    const { targetId } = await sendAndWait(conn, nextId(), "Target.createTarget", { url: "about:blank" }, undefined, remaining()) as { targetId: string };
    const { sessionId } = await sendAndWait(conn, nextId(), "Target.attachToTarget", { targetId, flatten: true }, undefined, remaining()) as { sessionId: string };

    // 请求级过滤（batch-01 R1-M-02）：所有请求经 Fetch 域——非顶层 URL 命中内网一律 fail，
    // 页面 JS 对内网的 fetch/XHR/子资源不再可能把响应写进 DOM 回读。顶层导航保留双复核。
    await sendAndWait(conn, nextId(), "Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId, remaining());
    let fetchMsgId = 1;
    offFetch = conn.onMessage((m) => {
      if (m.method !== "Fetch.requestPaused" || m.sessionId !== sessionId) return;
      const p = m.params as { requestId: string; request?: { url?: string } };
      const reqUrl = String(p.request?.url ?? "");
      let host = "";
      try { host = new URL(reqUrl).hostname; } catch { /* 无法解析的请求 URL 按 continue 放行（导航失败自然回落） */ }
      // 子请求过滤不受 MOOX_RENDER_ALLOW_PRIVATE 影响（batch-01 R1-M-02）：逃生口仅放行
      // 顶层导航（本地夹具的顶层是 127.0.0.1）——页面 JS 对内网的请求恒拦，保证逃生口
      // 语义收窄且本地夹具即可端到端验证拦截。
      const blocked = host !== "" && reqUrl !== url && isPrivateHost(host);
      const reply = blocked
        ? { method: "Fetch.failRequest", params: { requestId: p.requestId, errorReason: "AccessDenied" } }
        : { method: "Fetch.continueRequest", params: { requestId: p.requestId } };
      conn.send({ id: fetchMsgId++, ...reply, sessionId });   // CDP 命令必须带 id（无 id 会被浏览器忽略，导航将永远 paused）
    });

    await sendAndWait(conn, nextId(), "Page.enable", {}, sessionId, remaining());   // batch-01 R1-M-03：await（原 sendCdp 与导航竞态，重定向丢 loadEventFired）
    const loaded = onceEvent(conn, "Page.loadEventFired", remaining(), sessionId);
    loaded.catch(() => {});   // 防悬挂 rejection：await loaded 前任何路径抛错时，超时 reject 仍有消费者（否则 unhandledRejection 崩进程）
    // batch-02 N-07：导航失败（DNS/连接/超时）时 navigate 的 result 带 errorText——错误页
    // 同样触发 loadEventFired 且 outerHTML 被采纳为"正文"（实测 DNS 错误页 310B 入库），
    // 必须在 load 等待前快速失败回落静态。
    const nav = await sendAndWait(conn, nextId(), "Page.navigate", { url }, sessionId, remaining()) as { errorText?: string };
    if (nav.errorText) throw new RenderError(`navigation failed: ${nav.errorText}`);
    await loaded;
    await sleep(Math.min(RENDER_SETTLE_MS, Math.max(0, deadline - Date.now())));   // JS 框架渲染稳定窗（预算内）

    // 大小预查（batch-01 R1-M-12）：超大 DOM 不进全量序列化（内存尖峰 ≈3×串长）
    const lenRes = await sendAndWait(conn, nextId(), "Runtime.evaluate", { expression: "document.documentElement.outerHTML.length", returnByValue: true }, sessionId, remaining()) as { result?: { value?: number } };
    if (Number(lenRes.result?.value ?? 0) > RENDER_DOM_CAP) throw new RenderError("rendered page too large");

    // SSRF 复核：渲染跟随重定向，取最终 target url 再过内网过滤
    const info = await sendAndWait(conn, nextId(), "Target.getTargetInfo", { targetId }, sessionId, remaining()) as { targetInfo?: { url?: string } };
    const finalUrl = info.targetInfo?.url || url;
    let finalHost = "";
    try { finalHost = new URL(finalUrl).hostname; } catch { /* 解析失败按原样放行（与 extract.ts 重定向复核同判，fail-open 已知口径） */ }
    if (isPrivateHost(finalHost) && !allowPrivate) throw new RenderError("intranet target (redirect)");

    const evalRes = await sendAndWait(conn, nextId(), "Runtime.evaluate", {
      expression: "document.documentElement.outerHTML",
      returnByValue: true,
    }, sessionId, remaining()) as { result?: { value?: string } };
    const html = evalRes.result?.value || "";
    if (html.length < 500) throw new RenderError("rendered page too small");
    return { html, finalUrl };
  } finally {
    offFetch?.();
    if (child) {
      killTree(child);
      await new Promise<void>((r) => {                       // batch-01 R1-M-09：等进程真退出再删目录（win32 句柄竞态）
        const t = setTimeout(r, 2000);
        child!.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (profileDir) {
      try { rmSync(profileDir, { recursive: true, force: true }); }
      catch (e) { pendingCleanup.push(profileDir); console.warn(`[moox-render] profile 清理失败已登记待清扫: ${profileDir} (${String((e as Error & { code?: string }).code || e)})`); }
    }
    const stillPending: string[] = [];
    for (const dir of pendingCleanup.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { stillPending.push(dir); }
    }
    pendingCleanup.push(...stillPending);
    const left = (inFlightByCaller.get(callerId) ?? 1) - 1;   // batch-01 R1-M-11：per-caller 释放
    if (left <= 0) inFlightByCaller.delete(callerId); else inFlightByCaller.set(callerId, left);
  }
}
