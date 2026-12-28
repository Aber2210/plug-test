import type { Db } from "../db/index.js";
import { auditLogs } from "../db/schema.js";

/**
 * 审计日志（02 §4.3 第 4 条 / 01 裁决 15）：只追加。
 * 覆盖动作：register / login / login-fail / otp-request / reset-otp-request /
 * reset / change-password / delete-user / sessions-revoke / rate-limited
 * （S2 追加：order.create / order.settle / admin.config / admin.user / mode.change（W1a 遗留补列——
 * mode.ts 此前直插 audit_logs，联合类型本波补齐）/ quota 回滚不单列，随 order.settle detail）。
 * 安全红线：detail 只存非敏感字段（状态码、类型等），绝不写入密码/令牌/验证码/上游 key。
 */

export type AuditAction =
  | "register"
  | "login"
  | "login-fail"
  | "otp-request"
  | "reset-otp-request"
  | "reset"
  | "change-password"
  | "delete-user"
  | "sessions-revoke"
  | "rate-limited"
  | "order.create"
  | "order.settle"
  | "pay.notify"
  | "admin.config"
  | "admin.user"
  | "mode.change"
  // R1-code P1-3：生效方案键指向已删除/改名的方案（管理台删档后存量订阅行）→ 回退 free 的审计线索
  | "plan.fallback"
  // §3.17 注册域名管控：命中黑名单/不在白名单的注册尝试被拒（actor=target=email，detail 含域名与模式）
  | "signup.blocked"
  // A-124：订单退款登记（status → refunded，同事务重算剩余有效付费订阅）
  | "order.refund";

export function writeAudit(
  db: Db,
  params: { action: AuditAction; actor?: string; target?: string; detail?: string; ip?: string },
): void {
  db.insert(auditLogs)
    .values({
      at: Date.now(),
      actor: params.actor ?? "",
      action: params.action,
      target: params.target ?? "",
      detail: params.detail ?? "",
      ip: params.ip ?? "",
    })
    .run();
}
