// 审计动作下拉单一来源（U-111）：覆盖 server/src 下全部 writeAudit action、
// AuditAction 联合类型（含 mode.ts 直插 audit_logs 的 mode.change）及 auth.ts auditActionFor 动态返回动作。
// 防漏回归由 tests/client/wp6-ui-probe.mjs 扫描 server/src 源码集合断言为子集。
export const AUDIT_ACTIONS = Object.freeze([
  'admin.config',
  'admin.user',
  'change-password',
  'delete-user',
  'login',
  'login-fail',
  'mode.change',
  'order.create',
  'order.refund',
  'order.settle',
  'otp-request',
  'pay.notify',
  'plan.fallback',
  'rate-limited',
  'register',
  'reset',
  'reset-otp-request',
  'sessions-revoke',
  'signup.blocked',
]);
