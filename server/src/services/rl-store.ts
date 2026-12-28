import { createHash, createHmac } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { and, eq, lt, notInArray, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../db/index.js";
import { rlArticles, rlAssets } from "../db/schema.js";
import { extractPageText, extractReadableBlocks, extractReadableHtml, isPrivateHost } from "./extract.js";
import { safeFetch } from "../lib/safe-fetch.js";
import { renderPage, isRenderAvailable, detectBrowserPath } from "./render.js";

/** SPA 壳判据（与扩展端 ai.js isLikelySpaShell 同构）：加载措辞，或正文<300 字且原始 markup>8KB。
 * batch-01 修复：R1-M-13 导出（可测性）；R1-M-17 措辞分支收紧到"文本极短（≤120 字）且命中
 * 加载措辞"——真壳的提取文本通常只有一句加载语；正常短文即便开头夹带 loading/reload 词
 * 也不再误判为壳（服务端误判代价=渲染+渲染槽占用，比扩展端放大）。 */
export function isShellLikely(text: string, rawLen: number): boolean {
  const t = String(text || "");
  if (t.length > 600) return false;
  if (t.length <= 120 && /loading|正在加载|加载中|reload|重新加载|switch to the new design|请启用.?javascript|enable javascript/i.test(t)) return true;
  if (t.length >= 300) return false;
  return t.length === 0 || rawLen > 8000;
}

/**
 * 稍后读全文库（阶段 B）：保存/首读时服务端解析一次（对齐 Pocket/karakeep 调研结论——
 * 解析在入库时做一次，不在阅读时反复做）。内容按 (user_id, url_hash) 唯一；图片重托管
 * （karakeep #1563 方案：提取图片→下载为资产→src 重写为签名资产 URL，防盗链/离线/原站下线）。
 */

const ARTICLES_PER_USER = 2000;   // 每用户全文上限：超出按 fetchedAt 最旧先逐出（LRU）
const IMAGES_PER_ARTICLE = 50;    // 单文图片上限（karakeep 同口径建议值）
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const ASSET_TOKEN_TTL = 90 * 86400000;   // 资产 URL 签名 90 天（阅读缓存寿命同量级）

const positiveEnv = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
/** 预解析 freshness 窗口（默认 10 分钟，可经 MOOX_RL_FRESHNESS_MS 覆盖）：窗口内 POST 直接短路返回已存内容 */
export const getArticleFreshnessMs = (): number => positiveEnv("MOOX_RL_FRESHNESS_MS", 10 * 60_000);
const getImageConcurrency = (): number => Math.max(1, Math.min(8, Math.floor(positiveEnv("MOOX_RL_IMAGE_CONCURRENCY", 4))));
const getImageTimeoutMs = (): number => positiveEnv("MOOX_RL_IMAGE_TIMEOUT_MS", 5_000);
const getImageBudgetMs = (): number => positiveEnv("MOOX_RL_IMAGE_BUDGET_MS", 10_000);
const getUpsertBudgetMs = (): number => positiveEnv("MOOX_RL_UPSERT_BUDGET_MS", 20_000);
const getAssetGraceMs = (): number => positiveEnv("MOOX_RL_ASSET_GRACE_MS", 24 * 3600_000);

/** URL 规范化：小写 host、去 fragment、保留 query（同页去重键） */
export function canonicalUrl(raw: string): string {
  const u = new URL(raw);
  u.hash = "";
  u.hostname = u.hostname.toLowerCase();
  return u.href;
}
export function urlHash(raw: string): string {
  return createHash("sha256").update(canonicalUrl(raw)).digest("hex");
}

/** 资产 URL 签名（HMAC exp.id）：<img> 无 Authorization 头，签名即鉴权（karakeep 同思路） */
function assetKey(secret: string): string {
  return createHash("sha256").update(secret + ":rl-asset").digest("hex");
}
export function signAssetToken(secret: string, assetId: string, now = Date.now()): string {
  const exp = now + ASSET_TOKEN_TTL;
  const sig = createHmac("sha256", assetKey(secret)).update(exp + "." + assetId).digest("hex").slice(0, 24);
  return exp.toString(36) + "." + sig;
}
export function verifyAssetToken(secret: string, assetId: string, token: string): boolean {
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = parseInt(token.slice(0, dot), 36);
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = createHmac("sha256", assetKey(secret)).update(exp + "." + assetId).digest("hex").slice(0, 24);
  return sig.length === want.length && sig === want;   // 等长比较防时序旁路（自托管低危面，从简）
}

function articleView(row: typeof rlArticles.$inferSelect, baseUrl: string) {
  const html = gunzipSync(Buffer.from(row.html, "base64")).toString("utf8");
  return {
    url: row.url,
    hash: row.contentHash,
    html,
    text: row.text,
    // batch-01 R1-M-15：降级信号通道（扩展端 degraded 三件套的服务端等价物）——壳回落入库
    // 时阅读端可据此出提示，不再静默把壳当正文（不改存储 schema，读取时按当前内容重判）。
    shell: isShellLikely(row.text, Buffer.byteLength(html)),
    assetCount: row.assetCount,
    bytes: row.bytes,
    fetchedAt: row.fetchedAt,
    articlePath: `${baseUrl}/api/v2/rl/article`,
  };
}

export function getArticle(db: Db, userId: string, url: string) {
  const row = db.select().from(rlArticles)
    .where(and(eq(rlArticles.userId, userId), eq(rlArticles.urlHash, urlHash(url))))
    .get();
  return row ?? null;
}

export function deleteArticle(db: Db, userId: string, url: string): boolean {
  const h = urlHash(url);
  const delA = db.delete(rlAssets).where(and(eq(rlAssets.userId, userId), eq(rlAssets.urlHash, h))).run();
  const delR = db.delete(rlArticles).where(and(eq(rlArticles.userId, userId), eq(rlArticles.urlHash, h))).run();
  return delR.changes > 0 || delA.changes > 0;
}

/** 单图下载（SSRF 同源防护：safeFetch 逐跳 ≤5 跳校验 + 连接期 socket DNS lookup 防 rebinding；单图超时 + 总预算信号） */
async function downloadImage(src: string, budgetSignal: AbortSignal, timeoutMs: number): Promise<{ mime: string; buf: Buffer } | null> {
  let parsed: URL;
  try { parsed = new URL(src); } catch { return null; }
  if (!/^https?:$/.test(parsed.protocol)) return null;
  if (isPrivateHost(parsed.hostname)) return null;
  if (budgetSignal.aborted) return null;
  const ctrl = new AbortController();
  const onBudgetAbort = () => ctrl.abort();
  budgetSignal.addEventListener("abort", onBudgetAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await safeFetch(src, { signal: ctrl.signal, allowPrivate: false, maxRedirects: 5 });
    if (!res.ok) return null;
    const mime = (res.headers.get("content-type") || "").split(";")[0]?.trim() || "";
    if (!/^image\/(png|jpeg|gif|webp|avif|svg\+xml|bmp|x-icon|vnd\.microsoft\.icon)$/.test(mime)) return null;
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > IMAGE_MAX_BYTES) { try { await reader.cancel(); } catch { /* 取消即可 */ } return null; }
      chunks.push(value as Uint8Array);
    }
    return { mime, buf: Buffer.concat(chunks.map((c) => Buffer.from(c))) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    budgetSignal.removeEventListener("abort", onBudgetAbort);
  }
}

/**
 * 抓取 + 净化 + 图片重托管 + 入库（幂等 upsert）。返回文章视图；抓取失败抛出原错误。
 * 图片策略（karakeep #1563）：提取净化后 HTML 里的绝对 src → 下载为资产 → 重写为签名 URL；
 * 下载失败/超限的图保留原 src（阅读端直接热链，降级可接受）。
 */
export async function upsertArticle(
  db: Db,
  userId: string,
  url: string,
  secret: string,
  baseUrl: string,
  log?: FastifyBaseLogger,
): Promise<ReturnType<typeof articleView>> {
  const h = urlHash(url);
  const deadline = Date.now() + getUpsertBudgetMs();   // upsert 总预算（默认 20s，与客户端 25s timeoutMs 对齐）
  // batch-01 R1-M-08：MOOX_RENDER_ALLOW_PRIVATE 逃生口仅作用于渲染路径（render.ts 自读 env），
  // 不再透传静态提取——原实现把静态 SSRF 闸门一并放开（变量名 RENDER 语义失真）。
  const out = await extractPageText(url, { limit: 40000, rich: true, htmlCap: 150000 });
  const extracted = out.html ?? "";
  let html = extracted;
  let text = out.text;

  // 渲染增强（渲染方案②，2026-11-16）：静态命中 SPA 壳（加载措辞 / 正文<300 字且原始
  // markup>8KB）且本机浏览器可用 → CDP 无头渲染重取；渲染文本更长才采用，失败/忙回落。
  // batch-01 R1-M-05：rawLen 语义对齐扩展端（原始抓取 HTML 字节数 out.bytes，而非净化产物）——
  // script 密集壳净化后仅几十字节，原实参使 rawLen>8000 判据对目标类永不触发。
  const renderUsable = isShellLikely(text, out.bytes) && isRenderAvailable();
  // batch-01 R1-M-19：空净化产物（零文本无空白壳）且渲染可救时放行到渲染块，不再先 throw 502 挡死救援。
  if (!extracted && !renderUsable) throw new Error("empty extraction");

  // batch-01 R1-M-16：登录墙/验证码墙守卫——渲染产物比壳长几乎必然成立（墙页有表单文案），
  // 无守卫时墙内容被主动采纳为"正文"。限定 <title>/<h1> 命中才拒采（降低正文误伤）。
  const WALL_RE = /<(?:title|h1)[^>]*>[^<]*(?:log ?in|sign ?in|登录|注册|验证码|captcha)[^<]*<\/(?:title|h1)>/i;
  if (renderUsable) {
    try {
      const { html: rendered } = await renderPage(detectBrowserPath(process.env), url, userId);   // batch-01 R1-M-11：per-caller 并发
      const richHtml = extractReadableHtml(rendered, url, 150000);
      const richText = extractReadableBlocks(rendered).join("\n\n").slice(0, 40000);
      if (richText.length > text.length && !WALL_RE.test(richHtml)) { html = richHtml; text = richText; }
    } catch (e) {
      // batch-01 R1-M-14：回落不再静默（忙风暴/壳回落/泄漏不可诊断）——pino 已是依赖，接入 warn
      log?.warn({ url, err: String((e as Error).message || e) }, "rl render fallback");
    }
  }

  // contentHash 在重写 src 为带时效 token 的资产 URL 之前计算：内容不变时 hash/ETag 恒定（304 可命中）
  const contentHash = createHash("sha256").update(text + "\u0000" + html).digest("hex");

  // 图片重托管：有界并发（默认 4）+ 单图超时（默认 5s）+ 图片阶段/整单总预算（预算耗尽返回已下载部分，原 src 兜底）
  const uniqueSrcs = Array.from(new Set(Array.from(html.matchAll(/<img src="(https?:\/\/[^"]+)"/g)).map((m) => m[1] ?? "").filter(Boolean)))
    .slice(0, IMAGES_PER_ARTICLE);
  const imageBudgetMs = Math.max(0, Math.min(getImageBudgetMs(), deadline - Date.now()));
  const budgetCtrl = new AbortController();
  const budgetTimer = setTimeout(() => budgetCtrl.abort(), imageBudgetMs);
  budgetTimer.unref?.();
  const downloadedBySrc = new Map<string, { mime: string; buf: Buffer }>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < uniqueSrcs.length && !budgetCtrl.signal.aborted) {
      const src = uniqueSrcs[cursor++] as string;
      const img = await downloadImage(src, budgetCtrl.signal, getImageTimeoutMs()).catch(() => null);
      if (img) downloadedBySrc.set(src, img);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(getImageConcurrency(), uniqueSrcs.length) }, () => worker()));
  } finally {
    clearTimeout(budgetTimer);
  }

  // 内容寻址确定性资产 ID（同内容同 ID，跨次 upsert 稳定）+ 宽限期 GC（只清理未再被引用且超宽限期的行）：
  // 其他端已缓存的旧 HTML 内 <img src> 在宽限期内不会 404，immutable URL 名副其实。
  const now = Date.now();
  const keepIds: string[] = [];
  const replacements: { src: string; id: string; mime: string; buf: Buffer }[] = [];
  for (const [src, { mime, buf }] of downloadedBySrc) {
    const contentSha = createHash("sha256").update(buf).digest("hex");
    const id = createHash("sha256").update(`${userId}|${h}|${src}|${contentSha}`).digest("hex").slice(0, 24);
    keepIds.push(id);
    replacements.push({ src, id, mime, buf });
  }

  db.transaction((tx) => {
    for (const { id, mime, buf } of replacements) {
      tx.insert(rlAssets).values({
        id, userId, urlHash: h, mime, bytes: buf.byteLength,
        data: buf.toString("base64"), createdAt: now,
      }).onConflictDoUpdate({
        target: rlAssets.id,
        set: { mime, bytes: buf.byteLength, data: buf.toString("base64"), createdAt: now },
      }).run();
    }
    const unreferencedCond = keepIds.length
      ? and(eq(rlAssets.userId, userId), eq(rlAssets.urlHash, h), notInArray(rlAssets.id, keepIds), lt(rlAssets.createdAt, now - getAssetGraceMs()))
      : and(eq(rlAssets.userId, userId), eq(rlAssets.urlHash, h), lt(rlAssets.createdAt, now - getAssetGraceMs()));
    tx.delete(rlAssets).where(unreferencedCond).run();

    let assetCount = 0;
    for (const { src, id } of replacements) {
      const assetUrl = `${baseUrl}/api/v2/rl/asset/${id}?t=${signAssetToken(secret, id)}`;
      html = html.split(`src="${src}"`).join(`src="${assetUrl}"`);
      assetCount++;
    }

    const gz = gzipSync(Buffer.from(html, "utf8")).toString("base64");
    tx.insert(rlArticles).values({
      userId, urlHash: h, url: canonicalUrl(url), html: gz, text,
      contentHash, bytes: gz.length, assetCount, fetchedAt: now,
    })
      .onConflictDoUpdate({
        target: [rlArticles.userId, rlArticles.urlHash],
        set: { html: gz, text, contentHash, bytes: gz.length, assetCount, fetchedAt: now, url: canonicalUrl(url) },
      })
      .run();

    // 每用户上限：超出按 fetchedAt 最旧逐出（不含当前）
    const cnt = tx.select({ n: sql<number>`count(*)` }).from(rlArticles).where(eq(rlArticles.userId, userId)).get();
    if ((cnt?.n ?? 0) > ARTICLES_PER_USER) {
      const oldest = tx.select({ urlHash: rlArticles.urlHash }).from(rlArticles)
        .where(eq(rlArticles.userId, userId))
        .orderBy(rlArticles.fetchedAt)
        .limit((cnt?.n ?? 0) - ARTICLES_PER_USER)
        .all();
      for (const o of oldest) {
        if (o.urlHash === h) continue;
        tx.delete(rlAssets).where(and(eq(rlAssets.userId, userId), eq(rlAssets.urlHash, o.urlHash))).run();
        tx.delete(rlArticles).where(and(eq(rlArticles.userId, userId), eq(rlArticles.urlHash, o.urlHash))).run();
      }
    }
  });

  const row = getArticle(db, userId, url);
  if (!row) throw new Error("rl-store: article missing after upsert");
  return articleView(row, baseUrl);
}

export function readArticle(db: Db, userId: string, url: string, baseUrl: string) {
  const row = getArticle(db, userId, url);
  return row ? articleView(row, baseUrl) : null;
}

export function readAsset(db: Db, assetId: string) {
  return db.select().from(rlAssets).where(eq(rlAssets.id, assetId)).get() ?? null;
}
