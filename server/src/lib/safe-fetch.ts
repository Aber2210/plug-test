import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { isPrivateHost, isPrivateIp } from "../../../client-core/private-host.js";

type HeadersInitLike = ConstructorParameters<typeof Headers>[0];

/**
 * 服务端安全 HTTP(S) 抓取（A-125 防 DNS rebinding + 逐跳重定向校验，零新增 npm 依赖）。
 * - 使用 Node 内建 node:http / node:https 的 `lookup` 钩子：DNS 解析发生在「实际建立 socket 的
 *   同一次解析」中，解析出的全部 A/AAAA 记录任一命中非公开段（回环/私有/链路本地/CGNAT/组播/
 *   未指定/IPv4-mapped 内网）即拒绝回调，连接不会建立——不存在“先 lookup 检查、后 connect 再解析”的 TOCTOU。
 * - 手工 `redirect` 逐跳循环（默认 ≤5 跳）：每一跳在发请求前解析绝对 URL、校验 http(s) 协议并跑
 *   isPrivateHost，任何中间跳指向内网立即抛 SafeFetchError 且不发该跳网络请求。
 * - 返回标准 web `Response`（补 `url` / `redirected` 属性），供上层 readBytesCapped 等接口无缝消费。
 * - 测试逃生口：`allowPrivate` 仅由内部参数透传，用户 HTTP 路由永不传 allowPrivate。
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class SafeFetchError extends Error {
  code: "SAFE_FETCH_PRIVATE" | "SAFE_FETCH_BAD_URL" | "SAFE_FETCH_REDIRECT_LIMIT" | "SAFE_FETCH_FAILED";
  constructor(code: SafeFetchError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// 测试专用 DNS 解析注入点（默认 null 使用系统 dns.promises.lookup）：仅用于证明防 DNS rebinding
// 在「解析到 127.0.0.1 的公网域名」场景于 socket 连接前拦截，生产路径恒为 null。
let testDnsLookupOverride: typeof dnsLookup | null = null;
export function setSafeFetchDnsLookupForTest(fn: typeof dnsLookup | null): void {
  testDnsLookupOverride = fn;
}

/** 供 socket 建连时调用的 DNS lookup：在连接的同一次解析中拒绝任何非公开 IP。 */
const safeLookup = ((hostname: string, options: number | { family?: number; all?: boolean }, cb: (...args: unknown[]) => void): void => {
  const opts = typeof options === "number" ? { family: options } : (options || {});
  const all = opts.all === true;
  const runLookup = testDnsLookupOverride ?? dnsLookup;
  runLookup(hostname, { all: true, verbatim: true, family: opts.family || 0 })
    .then((list: LookupAddress[] | LookupAddress) => {
      const addrs = Array.isArray(list) ? list : [list];
      if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
        const err = Object.assign(new Error(`refused non-public DNS result for ${hostname}`), { code: "EADDRNOTAVAIL" });
        if (all) cb(err, []);
        else cb(err, "", opts.family || 4);
        return;
      }
      if (all) {
        cb(null, addrs.map((a) => ({ address: a.address, family: a.family })));
      } else {
        const first = addrs[0] as LookupAddress;
        cb(null, first.address, first.family);
      }
    })
    .catch((err: unknown) => {
      if (all) cb(err, []);
      else cb(err, "", opts.family || 4);
    });
}) as LookupFunction;

function assertUrlAllowed(rawUrl: string, allowPrivate: boolean): URL {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new SafeFetchError("SAFE_FETCH_BAD_URL", "bad url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SafeFetchError("SAFE_FETCH_BAD_URL", "bad protocol");
  if (!allowPrivate && isPrivateHost(u.hostname)) throw new SafeFetchError("SAFE_FETCH_PRIVATE", "intranet target");
  return u;
}

/** 单次请求（永不自动跟随重定向），把 Node IncomingMessage 包装为 web Response。 */
function nodeRequestOnce(
  u: URL,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  allowPrivate: boolean,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    if (u.hostname.includes(":")) {
      // 方括号 IPv6 字面量由 Node 处理；非公开 IPv6 字面量已在 assertUrlAllowed 拒绝（除非 allowPrivate）
    } else if (isPrivateHost(u.hostname) && !allowPrivate) {
      reject(new SafeFetchError("SAFE_FETCH_PRIVATE", "intranet target"));
      return;
    }
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(u, {
      method,
      headers,
      lookup: allowPrivate ? undefined : safeLookup,
      agent: false,   // 不复用 keep-alive 池，确保每个请求都经过本次 lookup 校验（禁跨请求 DNS 缓存绕过）
    }, (nodeRes) => {
      const status = nodeRes.statusCode ?? 502;
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(nodeRes.headers)) {
        if (v == null) continue;
        // 跳转后的响应连接已关闭/交给 web stream，去掉逐跳连接控制头
        if (k === "connection" || k === "keep-alive" || k === "transfer-encoding") continue;
        if (Array.isArray(v)) for (const item of v) respHeaders.append(k, item);
        else respHeaders.set(k, String(v));
      }
      const bodyAllowedFinal = method !== "HEAD" && status !== 204 && status !== 304;
      let stream: ReadableStream<Uint8Array> | null = null;
      if (bodyAllowedFinal) {
        stream = new ReadableStream<Uint8Array>({
          start(controller) {
            nodeRes.on("data", (chunk: Buffer | string) => {
              try { controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)); }
              catch { /* 流已关闭 */ }
            });
            nodeRes.on("end", () => { try { controller.close(); } catch { /* 已关闭 */ } });
            nodeRes.on("error", (err) => { try { controller.error(err); } catch { /* 已关闭 */ } });
          },
          cancel() { nodeRes.destroy(); req.destroy(); },
        });
      } else {
        nodeRes.resume();
      }
      const webRes = new Response(stream, { status, statusText: nodeRes.statusMessage || "", headers: respHeaders });
      const currentUrl = u.href;
      Object.defineProperty(webRes, "url", { value: currentUrl, configurable: true });
      resolve(webRes);
    });
    req.on("error", (err) => reject(err));
    const onAbort = () => { req.destroy(new Error("aborted")); };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.end();
  });
}

function headersToRecord(init?: HeadersInitLike): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  new Headers(init).forEach((v, k) => {
    if (k === "host" || k === "connection" || k === "content-length") return;
    out[k] = v;
  });
  return out;
}

const nativeFetch = globalThis.fetch;

export interface SafeFetchOptions {
  headers?: HeadersInitLike;
  method?: string;
  signal?: AbortSignal;
  allowPrivate?: boolean;
  maxRedirects?: number;
  redirectErrorCode?: string;
}

/**
 * 逐跳手工跟随重定向的安全 fetch（≤5 跳）。
 * 中间跳或末跳 Location 指向内网/非 http(s) 时抛 SafeFetchError，且该跳请求绝不发出。
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<Response> {
  const {
    headers: rawHeaders,
    method = "GET",
    signal,
    allowPrivate = false,
    maxRedirects = 5,
    redirectErrorCode = "SAFE_FETCH_PRIVATE",
  } = opts;

  // 兼容夹具 monkey-patch globalThis.fetch（如 scripts/rl-store-fixture.mjs 的 fixture.test 桩）：
  // 仍执行逐跳手工重定向与每跳 isPrivateHost 校验，仅把传输交给被替换的 fetch（测试显式注入时才触发）。
  const mockedGlobalFetch = globalThis.fetch !== nativeFetch;

  let current = assertUrlAllowed(rawUrl, allowPrivate).href;
  const baseHeaders = headersToRecord(rawHeaders);
  for (let hop = 0; ; hop++) {
    if (signal?.aborted) throw new Error("aborted");
    assertUrlAllowed(current, allowPrivate);   // 每一跳发请求前复核协议与 hostname
    const res = mockedGlobalFetch
      ? await globalThis.fetch(current, { method, headers: baseHeaders, signal, redirect: "manual", credentials: "omit", cache: "no-store" } as RequestInit)
      : await nodeRequestOnce(new URL(current), method, baseHeaders, signal, allowPrivate);

    if (!REDIRECT_STATUSES.has(res.status)) {
      Object.defineProperty(res, "redirected", { value: hop > 0, configurable: true });
      return res;
    }
    const location = res.headers.get("location");
    // 丢弃重定向响应体并释放底层 socket
    try { await res.body?.cancel(); } catch { /* 忽略 */ }
    if (!location) return res;   // 无 Location 的重定向按普通响应交给上层判 HTTP 状态
    if (hop >= maxRedirects) throw new SafeFetchError("SAFE_FETCH_REDIRECT_LIMIT", "too many redirects");
    let next: URL;
    try { next = new URL(location, current); } catch { throw new SafeFetchError("SAFE_FETCH_BAD_URL", "bad redirect location"); }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new SafeFetchError("SAFE_FETCH_BAD_URL", "redirect to non-http protocol");
    }
    if (!allowPrivate && isPrivateHost(next.hostname)) {
      throw new SafeFetchError("SAFE_FETCH_PRIVATE", `redirect to intranet: ${redirectErrorCode}`);
    }
    current = next.href;
  }
}
