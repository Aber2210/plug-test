import type { FastifyReply } from "fastify";

/**
 * SSE 连接注册表（02 §4.1 services/sse-hub.ts；02 P1-7 根治面）。
 * - 按用户索引（广播域事件：snapshot / ai）；连接同时记录其 better-auth 会话 id；
 * - 吊销联动（00 安全红线：令牌吊销/改密 → 立即关闭该用户连接）机制：
 *   1) 主路径：better-auth databaseHooks.session.delete.after → closeBySession()
 *      （sign-out / revoke-session(s) / 改密吊销其余 / 找回吊销全部 / 注销级联全部命中）；
 *   2) 兜底：每条连接每 60s 复查会话行是否存在（轻量 SELECT），消失即关闭——
 *      覆盖直接改库等绕过 hook 的场景。
 * 帧格式沿用旧契约（js/common.js connectSyncEvents 实读）：
 *   hello: data: {"event":"hello","version":1}
 *   变更:  data: {"event":"change","version":N,"domain":"snapshot"|"ai"}（domain 缺省按 snapshot 兼容旧端）
 *   保活:  : ping（25s 注释行；客户端 90s 空闲超时以任意字节续命）
 */

const PING_INTERVAL_MS = 25_000;
const SESSION_RECHECK_MS = 60_000;
const MAX_PER_USER = 12;       // 每用户连接上限（B10/B32 口径：AI 页接入后 8→12；超限最旧让位）

type Conn = {
  userId: string;
  sessionId: string;
  reply: FastifyReply;
  pingTimer: NodeJS.Timeout;
  recheckTimer: NodeJS.Timeout;
  closed: boolean;
};

export class SseHub {
  #byUser = new Map<string, Set<Conn>>();
  #bySession = new Map<string, Set<Conn>>();
  /** 真实活跃连接计数（attach +1、幂等 detach -1；不随同会话多连接合并，P-122） */
  #activeCount = 0;

  /** 真实活跃 SSE 连接数（P-122 起 size 修正为连接口径；去重会话数请用 sessionCount） */
  get size(): number {
    return this.#activeCount;
  }

  get connectionCount(): number {
    return this.#activeCount;
  }

  /** 去重后的会话维度计数（#bySession.size；同一用户/会话开多条连接只算 1） */
  get sessionCount(): number {
    return this.#bySession.size;
  }

  /**
   * 注册一条已通过鉴权的 SSE 连接并开始保活。
   * @param sessionExists 会话存在性复查函数（返回 false 时关闭连接）。
   */
  attach(reply: FastifyReply, userId: string, sessionId: string, sessionExists: () => boolean): void {
    const conn: Conn = {
      userId,
      sessionId,
      reply,
      pingTimer: setInterval(() => this.#write(conn, ": ping\n\n"), PING_INTERVAL_MS),
      recheckTimer: setInterval(() => {
        // 兜底复查（机制说明见文件头）：会话行被删除（吊销/改密/注销）→ 立即关闭
        let alive = false;
        try {
          alive = sessionExists();
        } catch {
          alive = false;
        }
        if (!alive) this.detach(conn);
      }, SESSION_RECHECK_MS),
      closed: false,
    };
    // 每用户连接上限（审计 P1：v1 有 ≤8/B32 放宽 12，v5 重构时丢失）：超限最旧连接让位
    // （最新 UI 赢）——多标签页/多面板堆积时老连接被服务端关闭，客户端既有退避重连自然接管
    const userConns = this.#byUser.get(userId);
    if (userConns && userConns.size >= MAX_PER_USER) {
      for (const old of [...userConns]) {
        this.detach(old);
        if (userConns.size < MAX_PER_USER) break;
      }
    }
    if (!this.#byUser.has(userId)) this.#byUser.set(userId, new Set());
    this.#byUser.get(userId)!.add(conn);
    if (!this.#bySession.has(sessionId)) this.#bySession.set(sessionId, new Set());
    this.#bySession.get(sessionId)!.add(conn);
    this.#activeCount += 1;
    // 客户端断开/服务端关闭：清理定时器与索引（close/error/finish 多事件并发触发时 detach 幂等只减一次）
    reply.raw.on("close", () => this.detach(conn));
    reply.raw.on("error", () => this.detach(conn));
    reply.raw.on("finish", () => this.detach(conn));
  }

  /** 注销一条连接（幂等） */
  detach(conn: Conn): void {
    if (conn.closed) return;
    conn.closed = true;
    this.#activeCount = Math.max(0, this.#activeCount - 1);
    clearInterval(conn.pingTimer);
    clearInterval(conn.recheckTimer);
    this.#byUser.get(conn.userId)?.delete(conn);
    if (this.#byUser.get(conn.userId)?.size === 0) this.#byUser.delete(conn.userId);
    this.#bySession.get(conn.sessionId)?.delete(conn);
    if (this.#bySession.get(conn.sessionId)?.size === 0) this.#bySession.delete(conn.sessionId);
    try {
      conn.reply.raw.end();
    } catch {
      /* 已断开 */
    }
  }

  /** 向某用户全部连接广播域事件（快照/会话域变更时调用） */
  broadcast(userId: string, payload: Record<string, unknown>): void {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const conn of this.#byUser.get(userId) ?? []) this.#write(conn, frame);
  }

  /** 会话吊销联动（主路径）：关闭以该会话鉴权的全部连接 */
  closeBySession(sessionId: string): void {
    const conns = [...(this.#bySession.get(sessionId) ?? [])];
    for (const conn of conns) this.detach(conn);
  }

  /** 用户全部连接关闭（注销级联兜底） */
  closeByUser(userId: string): void {
    const conns = [...(this.#byUser.get(userId) ?? [])];
    for (const conn of conns) this.detach(conn);
  }

  #write(conn: Conn, frame: string): void {
    if (conn.closed) return;
    try {
      conn.reply.raw.write(frame);
    } catch {
      this.detach(conn);
    }
  }
}

/** SSE 响应头（旧契约对齐：text/event-stream + no-store + no-cache） */
export function sseHead(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}
