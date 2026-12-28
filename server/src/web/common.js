// Moox v5 服务端 Web 共享脚本（全部页面复用；CSP 禁内联脚本 → 独立文件）。
// 红线：渲染一律 textContent/createElement（P0-3 XSS 根治面，禁止 innerHTML 拼接不可信数据）；
// 语言字典 zh/en 双语；暗色模式 tokens.css（html.dark），偏好存 localStorage.mxWebTheme。

/* ---------- 主题（三态：auto 跟随系统 / light / dark；localStorage.mxWebTheme） ---------- */
/** 读当前偏好（'auto' | 'light' | 'dark'） */
export function getThemePref() {
  try { return localStorage.getItem('mxWebTheme') || 'auto'; } catch { return 'auto'; }
}
/** 写偏好并即时应用（html.dark；控制台/登录页的三态切换复用本函数） */
export function setThemePref(pref) {
  try { localStorage.setItem('mxWebTheme', pref); } catch { /* 忽略 */ }
  applyTheme();
}
/** 按当前偏好应用 html.dark（供 initTheme 与 setThemePref 共用，避免过期闭包） */
export function applyTheme() {
  const pref = getThemePref();
  const dark = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}
export function initTheme() {
  applyTheme();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  return () => {
    const cur = getThemePref();
    setThemePref(cur === 'dark' ? 'light' : 'dark');
  };
}

/* ---------- 双语字典（01 §六.4：新文案 100% 走 t()，zh/en 同步落键） ---------- */
const DICT = {
  zh: {
    'nav.ai': 'AI 助手',
    'nav.status': '状态',
    'nav.login': '登录',
    'nav.logout': '退出',
    'nav.admin': '管理台',
    'nav.theme': '主题',
    'nav.lang': 'EN',
    'portal.heroTitle': 'Moox 服务端',
    'portal.heroSub': '收纳标签 · 稍后阅读 · AI 助手 —— 账号与云端服务的家',
    'portal.cardAi': 'AI 助手',
    'portal.cardAiDesc': '多会话流式对话 · 云端历史 · 多端一致',
    'portal.cardStatus': '服务状态',
    'portal.cardStatusDesc': '版本 · 运行时长 · AI 上游 · 渠道 · 同步域',
    'portal.plans': '订阅方案',
    'portal.plansLoading': '加载中…',
    'portal.plansFail': '加载失败',
    'portal.free': '免费',
    'portal.perMonth': '元/月',
    'portal.perYear': '元/年',
    'portal.dailyQuota': '每日 AI {0} 次',
    'portal.install': '安装与接入',
    'portal.installStep1': '安装 Moox 浏览器扩展（Chrome / Edge）',
    'portal.installStep2': '打开扩展 设置 → 数据管理 → 服务器，填入本服务地址',
    'portal.installStep3': '注册并验证邮箱（验证码发往邮箱，沙箱驱动落服务端 outbox）',
    'portal.installStep4': '登录后即可使用 AI 助手 / 云同步 / 订阅',
    'portal.goAi': '进入 AI 助手',
    'portal.syncNote': '快照同步：扩展 数据管理 → 同步（账号通道，乐观锁 + 墓碑 + 90 天 GC）',
    'status.title': '服务状态',
    'status.version': '版本',
    'status.uptime': '运行时长',
    'status.aiMode': 'AI 上游',
    'status.aiUpstream': '上游透传（已配置）',
    'status.aiSandbox': '沙箱应答（未配置上游）',
    'status.aiModels': 'AI 模型',
    'status.channels': '支付渠道',
    'status.payDriver': '支付驱动',
    'status.sse': '实时同步',
    'status.snapshot': '快照同步',
    'status.snapshotOk': '已实现（/api/v2/sync · 乐观锁 + 墓碑 + 90 天 GC）',
    'status.adminHint': '账号与订单运营请到管理台（管理员账号登录）。',
    'common.seconds': '秒',
    'common.minutes': '分钟',
    'common.hours': '小时',
    'common.loading': '加载中…',
    'common.error': '出错了',
    'common.timeoutMsg': '请求超时（{0} 秒未响应）',
    'common.abortMsg': '请求已取消',
    'gate.pendingTitle': '账号已注册，待管理员审核',
    'gate.pendingDesc': '为保障服务安全，新账号需管理员审批后方可使用云端业务。审批通过后当前登录会话仍然有效，点击下方按钮即可刷新进入（不自动轮询）。',
    'gate.disabledTitle': '账号已被停用',
    'gate.disabledDesc': '当前账号已被管理员停用。如有疑问请联系管理员，或退出当前会话后切换其他账号。',
    'gate.emailLabel': '当前账号：',
    'gate.refreshStatus': '刷新审核状态',
    'gate.refreshing': '正在查询…',
    'gate.stillPending': '尚未通过审核，请稍后再试或联系管理员。',
    'gate.stillDisabled': '账号仍处于停用状态。',
    'gate.signOut': '退出登录',
    'common.you': '你',
    'common.close': '关闭',
    'auth.email': '邮箱',
    'auth.password': '密码',
    'auth.newPassword': '新密码（≥8 位，字母+数字）',
    'auth.otp': '邮箱验证码（6 位）',
    'auth.sendCode': '发送验证码',
    'auth.login': '登录',
    'auth.register': '注册',
    'auth.reset': '找回密码',
    'auth.toRegister': '注册账号',
    'auth.toReset': '忘记密码',
    'auth.backLogin': '返回登录',
    'auth.sending': '发送中…',
    'auth.codeSent': '验证码已发送（未配置 SMTP 时落服务端 outbox 日志）',
    'auth.needEmailPwd': '请输入邮箱和密码',
    'auth.pwdMismatch': '两次密码不一致',
    // 登录页（05 §2.8）：独立键，禁用语言判断 hack
    'login.brand': 'Moox',
    'login.title': '登录 Moox',
    'login.sub': '管理员与用户共用入口；登录后自动进入可用页面',
    'login.signing': '登录中…',
    'login.openAi': '打开 AI 助手',
    'login.toStatus': '服务状态 / 健康检查',
    'login.registerHint': '还没有账号？点此注册新账号',
    'login.tabPwd': '密码登录',
    'login.tabOtp': '验证码登录',
    'login.tabReg': '注册账号',
    'login.tabReset': '找回密码',
    'login.newPwdRule': '密码（≥8 位，含字母和数字）',
    'login.confirmPwd': '确认密码',
    'login.resendCode': '重发验证码',
    'login.verifyAndLogin': '验证并登录',
    'login.regVerifyHint': '验证码已发送至 {0}，请输入验证码完成验证',
    'login.resetSubmit': '重置密码',
    'login.resetDone': '密码已重置，请用新密码登录',
    'login.needEmail': '请输入邮箱',
    'login.needPwd': '请输入密码',
    'login.needOtp': '请输入邮箱验证码',
    'login.err.pwdWeak': '密码至少 8 位，且需同时包含字母和数字',
    'login.err.invalid': '邮箱或密码错误',
    'login.err.otp': '验证码错误或已过期',
    'login.err.exists': '该邮箱已注册，请直接登录或找回密码',
    'login.err.unverified': '邮箱未验证，请先完成邮箱验证',
    'login.err.banned': '账号已停用，请联系管理员',
    'login.err.rateLimited': '尝试过于频繁，请在 {0} 秒后重试',
    'login.err.generic': '操作失败，请稍后重试',
    'ai.newSession': '＋ 新会话',
    'ai.inputPlaceholder': '输入消息，Enter 发送 / Shift+Enter 换行',
    'ai.send': '发送',
    'ai.stop': '⏹ 停止',
    'ai.regen': '↻ 重新生成',
    'ai.copyLast': '⧉ 复制末条',
    'ai.model': '模型（服务端下发）',
    'ai.temperature': '温度（0–2）',
    'ai.maxTokens': '最大 tokens（0=默认）',
    'ai.rounds': '历史轮数',
    'ai.systemPrompt': '系统提示词',
    'ai.cloudHint': '☁ 会话存储于服务端，与插件（开启 AI 云同步后）双向一致。',
    'ai.empty': '暂无会话',
    'ai.noSessions': '暂无会话',
    'ai.quotaHint': '今日配额已用完，可到门户查看方案升级',
    'ai.saveFail': '云端保存失败（稍后重试）',
    'ai.delConfirm': '删除该会话？（云端同步删除）',
    'ai.renamePrompt': '重命名会话',
    'ai.copied': '已复制', 'ai.tipCopyPlain': '复制', 'ai.tipCopyMd': '复制 Markdown', 'ai.tipRedo': '重新生成',
    'ai.codeCopied': '代码已复制',
    'ai.loginTitle': '✨ Moox AI 助手',
    'ai.needLogin': '请先登录后使用',
    'ai.sessionExpired': '会话已过期，请重新登录',
    'cashier.title': '收银台',
    'cashier.sandbox': '沙箱收银台',
    'cashier.qrPlaceholder': '二维码占位（沙箱模式）',
    'cashier.qrNote': '接入真实商户后此处展示{0}二维码',
    'cashier.payBtn': '模拟支付成功（沙箱）',
    'cashier.paid': '已支付 ✓（可关闭本页，回到插件点「刷新权益」）',
    'cashier.status': '状态',
    'cashier.pending': '待支付',
    'cashier.needLogin': '沙箱支付需要登录（与订单同账号）',
    'cashier.badTicket': '支付链接无效或已使用',
    'cashier.back': '返回门户',
    'admin.title': 'Moox 管理台',
    'admin.needLogin': '请先使用管理员账号登录',
    'admin.needAdmin': '当前账号不是管理员',
    'admin.tabOverview': '概览',
    'admin.tabUsers': '用户',
    'admin.tabOrders': '订单与订阅',
    'admin.tabAi': 'AI 配置',
    'admin.tabFeatures': '功能开关',
    'admin.tabAudit': '审计日志',
    'admin.saved': '已保存并即时生效',
    'admin.search': '搜索邮箱…',
    'admin.ban': '停用',
    'admin.unban': '启用',
    'admin.plan': '改档',
    'admin.revoke': '重置会话',
    'admin.settle': '补单',
    'admin.note': '备注',
    'admin.upstreamKeyHint': '上游 Key（留空=不变；保存后任何响应不回显）',
    'admin.upstreamBaseHint': '上游 Base（留空=沙箱应答）',
    'admin.modelsHint': '模型列表（逗号分隔）',
    'admin.auditEmpty': '暂无审计记录',
  },
  en: {
    'nav.ai': 'AI Assistant',
    'nav.status': 'Status',
    'nav.login': 'Sign in',
    'nav.logout': 'Sign out',
    'nav.admin': 'Admin',
    'nav.theme': 'Theme',
    'nav.lang': '中',
    'portal.heroTitle': 'Moox Server',
    'portal.heroSub': 'Tab manager · Read later · AI assistant — home of your account & cloud services',
    'portal.cardAi': 'AI Assistant',
    'portal.cardAiDesc': 'Multi-session streaming · Cloud history · Multi-device',
    'portal.cardStatus': 'Service status',
    'portal.cardStatusDesc': 'Version · Uptime · AI upstream · Channels · Sync',
    'portal.plans': 'Plans',
    'portal.plansLoading': 'Loading…',
    'portal.plansFail': 'Failed to load',
    'portal.free': 'Free',
    'portal.perMonth': '/mo',
    'portal.perYear': '/yr',
    'portal.dailyQuota': '{0} AI requests / day',
    'portal.install': 'Install & connect',
    'portal.installStep1': 'Install the Moox browser extension (Chrome / Edge)',
    'portal.installStep2': 'Extension Settings → Data → Server: enter this server address',
    'portal.installStep3': 'Sign up and verify your email (OTP via mail; sandbox driver writes to server outbox)',
    'portal.installStep4': 'Sign in to use the AI assistant / cloud sync / subscription',
    'portal.goAi': 'Open AI Assistant',
    'portal.syncNote': 'Snapshot sync: extension Data → Sync (account channel; optimistic lock + tombstones + 90-day GC)',
    'status.title': 'Service status',
    'status.version': 'Version',
    'status.uptime': 'Uptime',
    'status.aiMode': 'AI upstream',
    'status.aiUpstream': 'Upstream passthrough (configured)',
    'status.aiSandbox': 'Sandbox responses (no upstream)',
    'status.aiModels': 'AI models',
    'status.channels': 'Payment channels',
    'status.payDriver': 'Pay driver',
    'status.sse': 'Realtime events',
    'status.snapshot': 'Snapshot sync',
    'status.snapshotOk': 'Implemented (/api/v2/sync · optimistic lock + tombstones + 90-day GC)',
    'status.adminHint': 'Accounts & orders operations live in the admin console (admin sign-in).',
    'common.seconds': 's',
    'common.minutes': 'min',
    'common.hours': 'h',
    'common.loading': 'Loading…',
    'common.error': 'Something went wrong',
    'common.timeoutMsg': 'Request timed out after {0}s',
    'common.abortMsg': 'Request cancelled',
    'gate.pendingTitle': 'Account registered, pending admin approval',
    'gate.pendingDesc': 'For security, new accounts must be approved by an administrator before using cloud features. Your session stays valid after approval — click below to refresh (no auto-polling).',
    'gate.disabledTitle': 'Account disabled',
    'gate.disabledDesc': 'This account has been disabled by an administrator. Contact an administrator for help, or sign out to use another account.',
    'gate.emailLabel': 'Account: ',
    'gate.refreshStatus': 'Refresh approval status',
    'gate.refreshing': 'Checking…',
    'gate.stillPending': 'Not approved yet. Please try again later or contact an administrator.',
    'gate.stillDisabled': 'Account is still disabled.',
    'gate.signOut': 'Sign out',
    'common.you': 'You',
    'common.close': 'Close',
    'auth.email': 'Email',
    'auth.password': 'Password',
    'auth.newPassword': 'New password (≥8 chars, letters+numbers)',
    'auth.otp': 'Email OTP (6 digits)',
    'auth.sendCode': 'Send code',
    'auth.login': 'Sign in',
    'auth.register': 'Sign up',
    'auth.reset': 'Reset password',
    'auth.toRegister': 'Create account',
    'auth.toReset': 'Forgot password',
    'auth.backLogin': 'Back to sign in',
    'auth.sending': 'Sending…',
    'auth.codeSent': 'Code sent (no SMTP configured: written to server outbox)',
    'auth.needEmailPwd': 'Enter email and password',
    'auth.pwdMismatch': 'Passwords do not match',
    // Login page (05 §2.8)
    'login.brand': 'Moox',
    'login.title': 'Sign in to Moox',
    'login.sub': 'Shared entry for admins and users; redirects to an available page after sign-in',
    'login.signing': 'Signing in…',
    'login.openAi': 'Open AI Assistant',
    'login.toStatus': 'Service status / health',
    'login.registerHint': 'No account yet? Create a new account',
    'login.tabPwd': 'Password',
    'login.tabOtp': 'Email code',
    'login.tabReg': 'Sign up',
    'login.tabReset': 'Reset password',
    'login.newPwdRule': 'Password (≥8 chars, letters & numbers)',
    'login.confirmPwd': 'Confirm password',
    'login.resendCode': 'Resend code',
    'login.verifyAndLogin': 'Verify & sign in',
    'login.regVerifyHint': 'Code sent to {0} — enter it to finish verification',
    'login.resetSubmit': 'Reset password',
    'login.resetDone': 'Password reset. Sign in with your new password.',
    'login.needEmail': 'Enter your email',
    'login.needPwd': 'Enter your password',
    'login.needOtp': 'Enter the email verification code',
    'login.err.pwdWeak': 'Password must be at least 8 characters with letters and numbers',
    'login.err.invalid': 'Invalid email or password',
    'login.err.otp': 'Invalid or expired verification code',
    'login.err.exists': 'This email is already registered — sign in or reset your password',
    'login.err.unverified': 'Email not verified — complete verification first',
    'login.err.banned': 'Account disabled, contact an administrator',
    'login.err.rateLimited': 'Too many attempts — retry in {0}s',
    'login.err.generic': 'Action failed — please try again later',
    'ai.newSession': '＋ New chat',
    'ai.inputPlaceholder': 'Type a message. Enter to send / Shift+Enter for newline',
    'ai.send': 'Send',
    'ai.stop': '⏹ Stop',
    'ai.regen': '↻ Regenerate',
    'ai.copyLast': '⧉ Copy last',
    'ai.model': 'Model (server-provided)',
    'ai.temperature': 'Temperature (0–2)',
    'ai.maxTokens': 'Max tokens (0 = default)',
    'ai.rounds': 'History rounds',
    'ai.systemPrompt': 'System prompt',
    'ai.cloudHint': '☁ Sessions are stored server-side; shared with the extension when AI cloud sync is on.',
    'ai.empty': 'No sessions',
    'ai.noSessions': 'No sessions',
    'ai.quotaHint': 'Daily quota used up — see plans on the portal',
    'ai.saveFail': 'Cloud save failed (will retry)',
    'ai.delConfirm': 'Delete this session? (synced to cloud)',
    'ai.renamePrompt': 'Rename session',
    'ai.copied': 'Copied', 'ai.tipCopyPlain': 'Copy', 'ai.tipCopyMd': 'Copy Markdown', 'ai.tipRedo': 'Regenerate',
    'ai.codeCopied': 'Code copied',
    'ai.loginTitle': '✨ Moox AI Assistant',
    'ai.needLogin': 'Sign in to continue',
    'ai.sessionExpired': 'Session expired, please sign in again',
    'cashier.title': 'Cashier',
    'cashier.sandbox': 'Sandbox cashier',
    'cashier.qrPlaceholder': 'QR placeholder (sandbox)',
    'cashier.qrNote': 'A real {0} QR shows here once a real gateway is wired',
    'cashier.payBtn': 'Simulate payment success (sandbox)',
    'cashier.paid': 'Paid ✓ (you can close this page and hit "Refresh" in the extension)',
    'cashier.status': 'Status',
    'cashier.pending': 'Pending',
    'cashier.needLogin': 'Sandbox payment requires sign-in (same account as the order)',
    'cashier.badTicket': 'Payment link invalid or already used',
    'cashier.back': 'Back to portal',
    'admin.title': 'Moox Admin',
    'admin.needLogin': 'Sign in with an administrator account first',
    'admin.needAdmin': 'This account is not an administrator',
    'admin.tabOverview': 'Overview',
    'admin.tabUsers': 'Users',
    'admin.tabOrders': 'Orders & Plans',
    'admin.tabAi': 'AI config',
    'admin.tabFeatures': 'Feature flags',
    'admin.tabAudit': 'Audit log',
    'admin.saved': 'Saved and effective immediately',
    'admin.search': 'Search email…',
    'admin.ban': 'Disable',
    'admin.unban': 'Enable',
    'admin.plan': 'Plan',
    'admin.revoke': 'Reset sessions',
    'admin.settle': 'Settle',
    'admin.note': 'Note',
    'admin.upstreamKeyHint': 'Upstream key (empty = keep current; never echoed back)',
    'admin.upstreamBaseHint': 'Upstream base URL (empty = sandbox responses)',
    'admin.modelsHint': 'Models (comma separated)',
    'admin.auditEmpty': 'No audit entries',
  },
};

let lang = 'zh';
try { lang = localStorage.getItem('mxWebLang') === 'en' ? 'en' : 'zh'; } catch { /* 忽略 */ }

export function t(key, args) {
  const table = DICT[lang] ?? DICT.zh;
  let s = table[key] ?? DICT.zh[key] ?? key;
  if (args) for (let i = 0; i < args.length; i++) s = s.replace('{' + i + '}', String(args[i]));
  return s;
}

export function currentLang() { return lang; }

export function toggleLang() {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('mxWebLang', lang); } catch { /* 忽略 */ }
  location.reload();
}

/* ---------- 安全渲染（P0-3：textContent only） ---------- */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'html') node.innerHTML = String(v);   // 共享组件（图标 SVG）依赖，CSP 无内联脚本
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k in node) { try { node[k] = v; } catch { /* 忽略 */ } }
    else node.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

/* ---------- fetch 封装（同源 cookie 会话；401 → 回调可感知；headers 透传供 Retry-After 等读取） ---------- */
/* ---------- API base（P5-1）：Web 可与服务端不同址 ---------- */
const API_BASE_KEY = 'mxApiBase';
/** 归一化：去尾斜杠；只接受 http(s) 或空 */
export function normalizeApiBase(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : '';
}
/** 优先级：meta > 全局变量 > localStorage（meta 供构建期固定，localStorage 供运行期切换） */
export function resolveApiBase({ meta = '', stored = '', global = '' } = {}) {
  return normalizeApiBase(meta) || normalizeApiBase(global) || normalizeApiBase(stored);
}
export function getApiBase() {
  try {
    const meta = document.querySelector('meta[name="moox-api"]')?.content || '';
    return resolveApiBase({ meta, stored: localStorage.getItem(API_BASE_KEY) || '', global: globalThis.MOOX_API_BASE || '' });
  } catch { return ''; }
}
/** 相对路径拼到 base；绝对 URL 原样返回 */
export function apiUrl(path) {
  const b = getApiBase();
  return b && path.startsWith('/') ? b + path : path;
}

export async function api(path, { method = 'GET', body, headers = {}, timeoutMs = 30000, signal = null } = {}) {
  const ctrl = new AbortController();
  // 首次取消原因优先：外部 signal 主动取消恒 kind='abort'，定时器超时恒 kind='timeout'
  let abortKind = '';
  const onAbort = () => {
    if (!abortKind) abortKind = 'abort';
    ctrl.abort();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const ms = Number(timeoutMs);
  const timer = Number.isFinite(ms) && ms > 0
    ? setTimeout(() => { if (!abortKind) abortKind = 'timeout'; ctrl.abort(); }, ms)
    : null;
  try {
    const res = await fetch(apiUrl(path), {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: getApiBase() ? 'include' : 'same-origin',
      cache: 'no-store',   // 同扩展 httpFetch：禁启发式缓存（GET /sync 等状态端点必须读活）
      signal: ctrl.signal,
    });
    // 响应体读取同样在超时保护内（拿到 headers 不提前 clearTimeout，防慢 body 永久挂起）
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers };
  } catch (e) {
    if (abortKind === 'abort' || (!abortKind && signal?.aborted)) {
      const err = new Error(t('common.abortMsg'));
      err.kind = 'abort';
      throw err;
    }
    if (abortKind === 'timeout' || ctrl.signal.aborted || e?.name === 'AbortError') {
      const err = new Error(t('common.timeoutMsg', [String(Math.max(1, Math.round((ms || 30000) / 1000)))]));
      err.kind = 'timeout';
      throw err;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** v2 错误 message 提取（{error:{message}} 或 better-auth 平铺 {message}） */
export function errMsg(r, fallback) {
  return r?.json?.error?.message || r?.json?.message || fallback || ('HTTP ' + r?.status);
}

/* ---------- 登录后落地与账号审批专属引导（U-101 / A-102） ---------- */
/** 计算同源安全落地页：非法/开放重定向回退；无显式 target 时 admin→/console、普通用户→/app；非 admin 不去 /console */
export function resolvePostLoginUrl(role, target = '') {
  const raw = typeof target === 'string' ? target : '';
  const valid = !/[\u0000-\u001f\u007f]/.test(raw) && raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\');
  const pathname = valid ? raw.split('?')[0] : '';
  const isAdmin = role === 'admin';
  if (valid && pathname !== '/login' && pathname !== '/login/') {
    if ((pathname === '/console' || pathname.startsWith('/console/')) && !isAdmin) return '/app';
    return raw;
  }
  return isAdmin ? '/console' : '/app';
}

/** 统一「待管理员审核 / 已停用」引导卡（textContent/createElement 渲染，手动单次刷新，不轮询） */
export function renderAccountGate(kind, { email = '', target = '', root = null } = {}) {
  const isDisabled = kind === 'disabled';
  const host = root || document.querySelector('main') || document.body;
  applyTheme();
  const card = el('div', { class: 'kt-card login-card gate-card' });
  card.setAttribute('data-gate-kind', isDisabled ? 'disabled' : 'pending');
  card.id = 'account-gate-card';
  card.append(el('h2', { text: t(isDisabled ? 'gate.disabledTitle' : 'gate.pendingTitle') }));
  if (email) card.append(el('p', { class: 'hint gate-email', text: t('gate.emailLabel') + email }));
  card.append(el('p', { class: 'hint gate-desc', text: t(isDisabled ? 'gate.disabledDesc' : 'gate.pendingDesc') }));
  const gateMsg = el('p', { class: 'login-msg', role: 'status' });
  const refreshBtn = el('button', { class: 'kt-btn primary w-full gate-refresh-btn', type: 'button', text: t('gate.refreshStatus') });
  const outBtn = el('button', { class: 'kt-btn w-full gate-out-btn', type: 'button', text: t('gate.signOut') });
  let checking = false;
  refreshBtn.addEventListener('click', async () => {
    if (checking) return;
    checking = true;
    refreshBtn.disabled = true;
    refreshBtn.textContent = t('gate.refreshing');
    gateMsg.textContent = '';
    gateMsg.classList.remove('err');
    try {
      const r = await api('/api/v2/auth/get-session');
      const u = r.ok && r.json ? r.json.user : null;
      if (!u) { location.replace('/login'); return; }
      if (u.role !== 'pending' && u.role !== 'banned' && u.banned !== true) {
        location.replace(resolvePostLoginUrl(u.role, target));
        return;
      }
      const nowDisabled = u.role === 'banned' || u.banned === true;
      gateMsg.textContent = t(nowDisabled ? 'gate.stillDisabled' : 'gate.stillPending');
    } catch {
      gateMsg.textContent = t('common.error');
      gateMsg.classList.add('err');
    } finally {
      checking = false;
      refreshBtn.disabled = false;
      refreshBtn.textContent = t('gate.refreshStatus');
    }
  });
  outBtn.addEventListener('click', async () => {
    outBtn.disabled = true;
    try { await api('/api/v2/auth/sign-out', { method: 'POST', body: {} }); } catch { /* 忽略 */ }
    location.replace('/login');
  });
  card.append(refreshBtn, outBtn, gateMsg);
  host.replaceChildren(card);
  return card;
}

// 服务端 console.ts 对 pending/banned 会话托管的独立门控页（外部 module 脚本，符合 CSP script-src 'self'）
if (typeof document !== 'undefined' && document.body?.dataset?.mooxGate) {
  renderAccountGate(document.body.dataset.mooxGate, {
    email: document.body.dataset.mooxEmail || '',
    target: document.body.dataset.mooxTarget || '',
  });
}

/* ---------- toast ---------- */
let toastTimer = 0;
export function toast(text, ok = true) {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = text;
  node.style.display = 'block';
  node.style.background = ok ? 'var(--ok)' : 'var(--danger)';
  node.style.color = '#fff';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.style.display = 'none'; }, 2600);
}

/* ---------- 全站导航条（01 §4.1：未登录「AI｜状态｜登录」；已登录「AI｜状态｜user⟨Pro⟩ 退出」；
 *            管理台不走全站导航） ---------- */
export async function renderNav(active) {
  const nav = document.getElementById('nav');
  if (!nav) return;
  nav.replaceChildren();
  const inDiv = el('div', { class: 'nv-in' });
  inDiv.append(el('a', { class: 'nv-brand', href: '/', text: '◆ Moox' }));
  const links = el('nav', { class: 'nv-links' });
  links.append(el('a', { href: '/assistant', class: active === 'ai' ? 'on' : '', text: t('nav.ai') }));
  links.append(el('a', { href: '/api/v2/health', class: active === 'status' ? 'on' : '', text: t('nav.status') }));
  inDiv.append(links);
  const userBox = el('span', { class: 'nv-user', id: 'nv-user' });
  userBox.append(el('span', { class: 'hint', text: t('common.loading') }));
  inDiv.append(userBox);
  const langBtn = el('button', { class: 'nv-icon-btn', text: t('nav.lang'), onclick: toggleLang, title: 'zh / en' });
  inDiv.append(langBtn);
  nav.append(inDiv);

  // 登录态探测：better-auth get-session（200 + null = 未登录，不是 401 —— CONTRACT §3.5）
  let r = null;
  try { r = await api('/api/v2/auth/get-session'); } catch { r = null; }
  const u = r && r.json ? r.json.user : null;
  userBox.replaceChildren();
  if (!u) {
    userBox.append(el('a', { href: '/login', text: t('nav.login') }));
    return;
  }
  let planBadge = null;
  if (u.role !== 'pending' && u.role !== 'banned' && u.banned !== true) {
    try {
      const me = await api('/api/v2/me/usage');
      if (me.ok && me.json && me.json.plan && me.json.plan !== 'free') planBadge = me.json.plan;
    } catch { /* 忽略 */ }
  }
  userBox.append(el('span', { text: u.email }));
  if (planBadge) userBox.append(el('span', { class: 'nv-badge', text: planBadge }));
  userBox.append(el('button', {
    class: 'nv-link',
    text: t('nav.logout'),
    onclick: async () => {
      await api('/api/v2/auth/sign-out', { method: 'POST', body: {} });
      location.reload();
    },
  }));
}
