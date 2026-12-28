/**
 * AI 协议适配器（AI 配置完整化 · API 中转框架形态）。
 * 对外契约不变：客户端永远只说 OpenAI 格式（/api/v2/ai/chat/completions 与 SSE chunk 形状）；
 * 本模块负责「OpenAI 格式 ↔ 三协议上游」的双向翻译：
 * - openai：直通（原 ai-proxy 透传语义原样保留，含原始字节中继与错误透传）；
 * - anthropic：POST {base}/v1/messages —— system 抽取为顶层 system、content 映射为 text 块、
 *   x-api-key + anthropic-version 头、max_tokens 缺省 4096（Anthropic 必填）；SSE
 *   （message_start/content_block_delta/message_stop）→ OpenAI chunk（choices[0].delta.content）；
 * - gemini：{base}/v1beta/models/{model}:streamGenerateContent?alt=SSE（流式）/ :generateContent（非流式）
 *   —— messages 映射 contents（user/model，assistant→model）、system 抽取为 systemInstruction、
 *   x-goog-api-key 头；SSE candidates[0].content.parts[*].text → OpenAI chunk；
 * - 上游 4xx/5xx → 透传状态码 + 规范化错误体 {error:{message}}（openai 直通分支保持原文透传）；
 * - fetch-models：按协议调上游模型列表并归一为 [{id,label?}]（openai /models、anthropic /v1/models、
 *   gemini /v1beta/models，gemini 只保留支持 generateContent 的条目）。
 * 安全红线：apiKey 只出现在发往上游的请求头中，绝不落入任何响应/日志。
 */

export type AiProtocol = "openai" | "anthropic" | "gemini";
export const AI_PROTOCOLS: readonly AiProtocol[] = ["openai", "anthropic", "gemini"];

/** 模型目录条目（channel.models_json 与 fetch-models 归一形态） */
export type ProtocolModel = { id: string; label?: string };

/** OpenAI 形状消息（透传语义，宽松校验） */
type ChatMessage = { role?: unknown; content?: unknown };

/** anthropic-version 锁定版本（官方当前稳定版；升级需回归） */
const ANTHROPIC_VERSION = "2023-06-01";
/** Anthropic max_tokens 必填：客户端未提供时的缺省值 */
export const DEFAULT_MAX_TOKENS = 4096;

/** base 去首尾空白与尾斜杠 */
function trimBase(base: string): string {
  return String(base ?? "").trim().replace(/\/+$/, "");
}

/** OpenAI content 文本提取：string 原样；parts 数组只取 text 片段拼接（多模态其余部分丢弃） */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? (p as Record<string, unknown>).text as string : ""))
      .join("");
  }
  return "";
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

export type BuiltRequest = { url: string; headers: Record<string, string>; body: string };

/**
 * OpenAI 请求体 → 上游请求（URL/头/体）。payload 为客户端原样 JSON（fastify 已解析）；
 * model 以路由解析结果覆写（缺省注入/白名单结果），与旧行为一致。
 */
export function buildChatRequest(opts: {
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  stream: boolean;
  payload: Record<string, unknown>;
}): BuiltRequest {
  const base = trimBase(opts.baseUrl);
  const payload = opts.payload;
  const messages = Array.isArray(payload.messages) ? (payload.messages as ChatMessage[]) : [];

  // ---- openai：直通（仅覆写 model/stream，其余字段原样透传） ----
  if (opts.protocol === "openai") {
    const body: Record<string, unknown> = { ...payload, model: opts.model, stream: opts.stream };
    return {
      url: `${base}/chat/completions`,
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify(body),
    };
  }

  // ---- anthropic：system 抽取 + content 映射 text 块 + max_tokens 缺省 ----
  if (opts.protocol === "anthropic") {
    const systemParts: string[] = [];
    const msgs: Array<{ role: "user" | "assistant"; content: Array<{ type: "text"; text: string }> }> = [];
    for (const m of messages) {
      const role = String(m?.role ?? "");
      const text = contentText(m?.content);
      if (!text) continue;
      if (role === "system") { systemParts.push(text); continue; }
      if (role !== "user" && role !== "assistant") continue; // tool/function 等角色不支持，丢弃
      msgs.push({ role, content: [{ type: "text", text }] });
    }
    const mt = num(payload.max_tokens);
    const body: Record<string, unknown> = {
      model: opts.model,
      max_tokens: mt > 0 ? Math.floor(mt) : DEFAULT_MAX_TOKENS,
      stream: opts.stream,
      messages: msgs,
    };
    if (systemParts.length) body.system = systemParts.join("\n\n");
    const temperature = num(payload.temperature);
    if (Number.isFinite(temperature)) body.temperature = temperature;
    return {
      url: `${base}/v1/messages`,
      headers: {
        "content-type": "application/json",
        "x-api-key": opts.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    };
  }

  // ---- gemini：contents（user/model）+ systemInstruction + generationConfig ----
  const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
  const systemParts: string[] = [];
  for (const m of messages) {
    const role = String(m?.role ?? "");
    const text = contentText(m?.content);
    if (!text) continue;
    if (role === "system") { systemParts.push(text); continue; }
    contents.push({ role: role === "assistant" ? "model" : "user", parts: [{ text }] });
  }
  const body: Record<string, unknown> = { contents };
  if (systemParts.length) body.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  const gen: Record<string, unknown> = {};
  const temperature = num(payload.temperature);
  if (Number.isFinite(temperature)) gen.temperature = temperature;
  const mt = num(payload.max_tokens);
  if (mt > 0) gen.maxOutputTokens = Math.floor(mt);
  if (Object.keys(gen).length) body.generationConfig = gen;
  const action = opts.stream ? "streamGenerateContent?alt=SSE" : "generateContent";
  return {
    url: `${base}/v1beta/models/${encodeURIComponent(opts.model)}:${action}`,
    headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
    body: JSON.stringify(body),
  };
}

/**
 * 解析上游 SSE 的一个 data 帧 → OpenAI 增量。
 * 返回 {delta} 有内容增量；{done:true} 表示上游宣告流结束（openai [DONE] / anthropic message_stop）；
 * 其余帧（role 帧/usage 帧/message_start 等）返回空对象 = 忽略不转发。
 */
export function translateStreamFrame(protocol: AiProtocol, data: string): { delta?: string; done?: boolean } {
  if (data === "[DONE]") return { done: true };
  let j: Record<string, unknown> | null = null;
  try {
    j = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return {}; // 半截/心跳帧忽略
  }
  if (protocol === "openai") {
    const delta = (j as Record<string, any>)?.choices?.[0]?.delta?.content;
    return typeof delta === "string" && delta ? { delta } : {};
  }
  if (protocol === "anthropic") {
    const type = (j as Record<string, any>)?.type;
    if (type === "content_block_delta") {
      const d = (j as Record<string, any>)?.delta;
      // text_delta 为正文增量；thinking_delta 等不转发（对外契约只暴露正文）
      if (d?.type === "text_delta" && typeof d.text === "string" && d.text) return { delta: d.text };
      return {};
    }
    if (type === "message_stop") return { done: true };
    return {}; // message_start / content_block_start / content_block_stop / ping / error 收尾处理
  }
  // gemini（alt=SSE：每帧一个 GenerateContentResponse 分片）
  const parts = (j as Record<string, any>)?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const text = parts.map((pt) => (pt && typeof pt.text === "string" ? pt.text : "")).join("");
    if (text) return { delta: text };
  }
  return {};
}

/** 上游非流式 JSON → OpenAI 形状（openai 原样返回该对象；anthropic/gemini 拼接正文） */
export function translateJsonResponse(protocol: AiProtocol, json: unknown): Record<string, unknown> {
  if (protocol === "openai") return json as Record<string, unknown>;
  let text = "";
  if (protocol === "anthropic") {
    const content = (json as Record<string, any>)?.content;
    text = Array.isArray(content)
      ? content.map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("")
      : "";
  } else {
    const parts = (json as Record<string, any>)?.candidates?.[0]?.content?.parts;
    text = Array.isArray(parts)
      ? parts.map((pt) => (pt && typeof pt.text === "string" ? pt.text : "")).join("")
      : "";
  }
  return { choices: [{ message: { role: "assistant", content: text } }] };
}

/** 上游错误体规范化：尽量抽出人类可读 message（不含任何密钥；原文截断 300 字符兜底） */
export function upstreamErrorMessage(raw: string): string {
  try {
    const j = JSON.parse(raw) as Record<string, any>;
    const cand = j?.error?.message ?? j?.error?.msg ?? j?.message ?? (typeof j?.error === "string" ? j.error : "");
    if (typeof cand === "string" && cand) return cand;
  } catch { /* 非 JSON 原文兜底 */ }
  return raw.slice(0, 300) || "upstream error";
}

// ---- fetch-models（按协议调上游模型列表 → 归一 [{id,label?}]） ----

/** 模型列表请求（GET；apiKey 进对应协议头，绝不入 URL） */
export function buildModelsRequest(opts: { protocol: AiProtocol; baseUrl: string; apiKey: string }): { url: string; headers: Record<string, string> } {
  const base = trimBase(opts.baseUrl);
  if (opts.protocol === "anthropic") {
    return { url: `${base}/v1/models`, headers: { "x-api-key": opts.apiKey, "anthropic-version": ANTHROPIC_VERSION } };
  }
  if (opts.protocol === "gemini") {
    return { url: `${base}/v1beta/models`, headers: { "x-goog-api-key": opts.apiKey } };
  }
  // openai：base 含版本段（如 https://api.openai.com/v1）
  return { url: `${base}/models`, headers: { authorization: `Bearer ${opts.apiKey}` } };
}

/** 上游模型列表响应 → 归一 [{id,label?}]（去重、去空 id、label=id 时省略） */
export function parseModelsResponse(protocol: AiProtocol, json: unknown): ProtocolModel[] {
  const out: ProtocolModel[] = [];
  const push = (id: unknown, label?: unknown): void => {
    const mid = typeof id === "string" ? id.trim() : "";
    if (!mid) return;
    const lbl = typeof label === "string" && label.trim() && label.trim() !== mid ? label.trim() : undefined;
    out.push(lbl ? { id: mid, label: lbl } : { id: mid });
  };
  if (protocol === "gemini") {
    const list = (json as Record<string, any>)?.models;
    if (Array.isArray(list)) {
      for (const m of list) {
        // 只保留支持 generateContent 的条目（embed/ 等专用模型不进对话白名单）
        const methods = m?.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
        push(typeof m?.name === "string" ? m.name.replace(/^models\//, "") : "", m?.displayName);
      }
    }
  } else {
    const list = (json as Record<string, any>)?.data;
    if (Array.isArray(list)) {
      for (const m of list) push(m?.id, protocol === "anthropic" ? m?.display_name : undefined);
    }
  }
  // 跨协议统一去重（首个出现者保留，label 以先到为准）
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}
