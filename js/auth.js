// 账号模块（v5 重构）：唯一云端账号体系，对接服务端 /api/v2/auth/*（better-auth 契约）。
// 「未登录 = 纯本地」是唯一离线形态——本机账号域（本地注册/登录/找回）已按 00 裁决 #1 整体移除。
// 契约唯一依据 server/CONTRACT.md（实测 JSON），四个易错实测点：
//   1. 注册响应 token 恒为 null——注册不产生会话，须 email-otp/verify-email 成功后才拿 token；
//   2. get-session 无效凭据返回 200 + body null（不是 401），登录态探测用 /api/v2/me/usage（401）；
//   3. revoke-session 请求体收 {id: sessionId}（令牌治理后列表项无 token 原值，服务端对本人会话做 id→token 桥接）；
//   4. change-password 响应携带轮换后的新 token，必须立即落盘（旧 token 随即失效）。
//
// v5 官方 SDK 化：/api/v2/auth/** 全部端点改经 better-auth 官方客户端 SDK
//（js/vendor/better-auth-client.mjs，单文件 ESM vendor 产物，来源与重建见 js/vendor/README.md）
// ——端点语义/路径/响应解析/插件动作由 SDK 动态代理生成，本文件不再手写任何 auth 端点路径；
// 凭据与传输加固仍走自有封装：自定义 fetch（fetchOptions.customFetchImpl）接 httpFetch
//（30s 超时/结构化错误）并统一注入 Authorization: Bearer（token 出 enc:v1 加密信封）与 X-Lang。
// 注意：1.7.15 无官方 bearerClient（bearer 是服务端插件），令牌管理保留在加密信封由本模块负责。
import { storageGet, storageSet, storageRemove, getSettings, errMsg, now,
         encryptSecret, decryptSecret, httpFetch, httpErr } from './common.js';
import { MSG_TIMEOUTS } from '../client-core/timeouts.js';
import { createSessionGetter } from '../client-core/session-store.js';
import { createAuthClient, emailOTPClient } from './vendor/better-auth-client.mjs';

const SESSION_KEY = 'kt_session';       // {email, token(enc:v1 信封), loginAt, mode:'remote'}

// better-auth 在服务端的挂载点（server/src/auth/auth.ts basePath）。这是本文件唯一的
// auth 路径字面量：仅作为 SDK baseURL 的挂载前缀，各端点路径全部由 SDK 代理生成。
const AUTH_BASE = '/api/v2/auth';

const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');
// 密码策略（与服务端一致）：新设密码（注册/改密/找回）≥8 位且同时含字母和数字。
// 仅约束「新设」密码——登录入口不做格式校验。
const validPassword = (p) => {
  const s = p || '';
  return s.length >= 8 && /[a-zA-Z]/.test(s) && /\d/.test(s);
};
const PWD_RULE_MSG = () => errMsg('err.auth.pwdRule');
const noServerError = () => new Error(errMsg('err.auth.noServer'));

// 会话令牌落盘前加密（AES-GCM 静态加密，enc:v1 信封；decryptSecret 对旧明文原样兼容）
// batch-07 F-08 连带：encryptSecret 在密钥库不可用时改为抛错（不再静默落明文）。
// 会话令牌属凭据，同样不得明文落盘——失败时丢弃 token（重启后需重新登录），不降级明文。
const setSession = async (session) => {
  if (session.token) {
    try { session.token = await encryptSecret(session.token); }
    catch { session = Object.assign({}, session, { token: '' }); }
  }
  // N-102：统一在会话写入处广播账号代次变化（sync.js 监听 mxAccountEpoch/kt_session 递增 syncEpoch，中断迟到合并）
  await storageSet({ [SESSION_KEY]: session, mxAccountEpoch: Date.now() });
};

const bumpAccountEpoch = () => storageSet({ mxAccountEpoch: Date.now() });

// better-auth 原生错误码 → 本地化文案键（波次 V 契约问题③）：
// /api/v2/auth/** 的平铺 {message,code} 文案固定英文（CONTRACT §0），中文界面直接展示
// 会出现英文报错。此处按实测普查码集（CONTRACT §3.16）映射到 ERR_STRINGS 的双语键；
// 仅覆盖 better-auth 原生平铺形状——自封装错误服务端已随 X-Lang 双语，不得覆盖。
const BA_ERR_KEYS = {
  INVALID_OTP: 'err.ba.INVALID_OTP',
  INVALID_EMAIL_OR_PASSWORD: 'err.ba.INVALID_EMAIL_OR_PASSWORD',
  EMAIL_NOT_VERIFIED: 'err.ba.EMAIL_NOT_VERIFIED',
  BANNED_USER: 'err.ba.BANNED_USER',
  INVALID_EMAIL: 'err.ba.INVALID_EMAIL',
  INVALID_PASSWORD: 'err.ba.INVALID_PASSWORD',
  MISSING_OR_NULL_ORIGIN: 'err.ba.MISSING_OR_NULL_ORIGIN',
  VALIDATION_ERROR: 'err.ba.VALIDATION_ERROR',
  PASSWORD_TOO_SHORT: 'err.ba.PASSWORD_TOO_SHORT',
  PASSWORD_TOO_LONG: 'err.ba.PASSWORD_TOO_LONG',
  USER_ALREADY_EXISTS: 'err.ba.USER_ALREADY_EXISTS',
};

// v2 错误归一：两种形状（CONTRACT §1）——
//   自封装：HTTP 状态码 + {error:{code,message}}（me/usage、限流、Origin/Host 守卫等；
//           限流 429 对 /api/v2/auth/** 也走此形状，见 CONTRACT §2.3）
//   better-auth 原生：HTTP 状态码 + 平铺 {message,code}（/api/v2/auth/** 端点）
// 归一后统一 err.message（自封装=服务端双语随 X-Lang；原生=按码本地化，未收录码回退原文）、
// err.mxCode（机器码）、err.retryAfter（限流）。
const apiError = (res) => {
  const j = res.json || {};
  const selfWrapped = j.error && typeof j.error === 'object';
  const code = (selfWrapped && j.error.code) || j.code || '';
  let msg = (selfWrapped && j.error.message) || j.message || `HTTP ${res.status}`;
  if (!selfWrapped && code && BA_ERR_KEYS[code]) msg = errMsg(BA_ERR_KEYS[code]);
  const err = httpErr(res.status, msg);
  err.mxCode = code;
  try {
    const ra = parseInt((res.headers && res.headers.get('retry-after')) || '', 10);
    if (Number.isFinite(ra) && ra > 0) err.retryAfter = ra;
  } catch { /* headers 不可用忽略 */ }
  return err;
};

// ---------------- 官方 SDK 客户端（/api/v2/auth/** 唯一出口） ----------------

// SDK 自定义 fetch：better-fetch 每个请求最终调到这里。职责三件事——
//   1. 注入 Authorization: Bearer（token 读 enc:v1 信封并解密；与旧 remote(token) 同源；
//      sign-up/sign-in 无会话时自动不带，与旧行为等价——服务端对无效/过期 Bearer 一律忽略）
//   2. 注入 X-Lang（服务端错误文案语言协商，better-auth 原生端点文案固定英文见契约 §0）
//   3. 传输走 httpFetch（MSG_TIMEOUTS.swHttpMs = 30s 总超时/结构化 timeout|network 错误）；非 2xx 直接抛 apiError
//      （与旧实现同一错误形状：err.status/errcode/kind/mxCode/retryAfter）——better-fetch
//      不吞自定义 fetch 的异常（无 catchAllError），SDK 动作会原样 reject 该错误；
//      2xx 包一层真 Response 交还 better-fetch 做响应解析（get-session 200+null → data null）。
// 注意：不透传 SDK 默认的 credentials:'include'——旧客户端从不携带 Cookie，行为保持不变。
const sdkFetch = async (url, ctx = {}) => {
  const base = String(url).replace(/^([a-z]+:\/\/[^/]+).*/i, '$1');
  // 安全加固：明文 http（非本机）发密码/令牌前留痕——设置页有同款可见警告
  if (/^http:\/\//i.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(base)) {
    console.warn('[mx] 账号服务器使用 http:// 明文传输，凭据可能被窃听：', base);
  }
  const h = ctx.headers instanceof Headers ? ctx.headers : new Headers(ctx.headers || {});
  let lang = 'zh';
  try {
    const [session, settings] = await Promise.all([getSession(), getSettings()]);
    if (session && session.token) h.set('authorization', `Bearer ${session.token}`);
    lang = settings.mxLang === 'en' ? 'en' : 'zh';
  } catch { /* 读取失败按未登录/zh 处理，请求照发 */ }
  if (lang === 'en') h.set('x-lang', 'en');
  const res = await httpFetch(String(url), {
    method: ctx.method || 'GET',
    headers: h,
    body: ctx.body || undefined,
    signal: ctx.signal || null,
    timeoutMs: MSG_TIMEOUTS.swHttpMs,
  });
  if (!res.ok) throw apiError(res);
  // 204/205/304 无响应体（现行契约不会出现，防御性放行）；其余透传原文供 better-fetch 解析
  const headers = new Headers(res.headers);
  for (const k of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(k);
  return /^(204|205|304)$/.test(String(res.status))
    ? new Response(null, { status: res.status, headers })
    : new Response(res.text, { status: res.status, headers });
};

// 客户端按服务器地址缓存：accountServer 变更（设置页改址）即重建。createAuthClient 轻量
//（对象+代理），但插件状态与 baseURL 绑定，不复用旧实例。
let _client = null;
let _clientBase = '';
const getClient = async () => {
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const base = accountServer.replace(/\/$/, '') + AUTH_BASE;
  if (!_client || _clientBase !== base) {
    _client = createAuthClient({
      baseURL: base,
      plugins: [emailOTPClient()],   // email-otp 域动作（发码/verify/OTP 找回）
      fetchOptions: { customFetchImpl: sdkFetch },
    });
    _clientBase = base;
  }
  return _client;
};

// SDK 结果解包：{data,error} → data 或抛错。正常情况下 HTTP 错误已在 sdkFetch 内以
// apiError 抛出（SDK 动作 reject），此处 error 分支仅作防御兜底（保持同一错误形状）。
const unwrapSdk = (r) => {
  const { data, error } = r || {};
  if (error) {
    const code = error.code || '';
    const err = httpErr(error.status || 500,
      (code && BA_ERR_KEYS[code] && errMsg(BA_ERR_KEYS[code])) || error.message || `HTTP ${error.status || 500}`);
    err.mxCode = code;
    throw err;
  }
  return data;
};

// 统一远程请求（仅限非 better-auth 端点：/api/v2/me/usage、/api/v2/plans、/api/v2/orders——
// 这些不在官方 SDK 端点域内，保留旧实现；/api/v2/auth/** 一律走 getClient() SDK）。
async function remote(server, path, { method, body, token, timeoutMs } = {}) {
  const base = server.replace(/\/$/, '');
  // 安全加固：明文 http（非本机）发密码/令牌前留痕——设置页有同款可见警告
  if (/^http:\/\//i.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(base)) {
    console.warn('[mx] 账号服务器使用 http:// 明文传输，凭据可能被窃听：', base);
  }
  // 服务端错误文案语言协商：X-Lang 跟随界面语言（better-auth 原生端点文案固定英文，见契约 §0）
  let lang = 'zh';
  try { lang = (await getSettings()).mxLang === 'en' ? 'en' : 'zh'; } catch { /* 缺省 zh */ }
  // httpFetch：默认 MSG_TIMEOUTS.swHttpMs（30s 总超时，覆盖响应体读完）；只读小接口传更短的 timeoutMs（8s）。
  // 与页面侧 sendMsg 对齐关系（统一常量见 client-core/timeouts.js，A-107）：页面按分级超时
  // （只读 15s / 默认 35s / 下单 45s）严格大于本处 SW HTTP 预算（8s / swHttpMs 30s）+ 余量，
  // 杜绝「页面已放弃、SW 还在跑」（A-11 / A-107 旧注释误写 sendMsg 10s 与实际 5s/30s 漂移）。
  const res = await httpFetch(base + path, {
    timeoutMs: timeoutMs || MSG_TIMEOUTS.swHttpMs,
    method: method || (body ? 'POST' : 'GET'),
    headers: Object.assign(
      body ? { 'Content-Type': 'application/json' } : {},
      token ? { Authorization: `Bearer ${token}` } : {},
      lang === 'en' ? { 'X-Lang': 'en' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw apiError(res);
  return res.json;
}

// ---------------- 注册（建号 → 邮箱验证码 → verify 拿 token，三段式） ----------------

// 第 1 步：创建未验证账号（服务端自动发送 6 位验证码）。响应 token 恒为 null——
// 注册不产生会话；重复邮箱同样 200（邮箱枚举保护，不得以注册响应判断邮箱存在性）。
// SDK 动作：signUp.email → POST /sign-up/email。
export async function signUpEmail({ email, password, name } = {}) {
  email = (email || '').trim().toLowerCase();
  const client = await getClient();
  if (!validEmail(email)) throw new Error(errMsg('err.auth.badEmail'));
  if (!validPassword(password)) throw new Error(PWD_RULE_MSG());
  const r = unwrapSdk(await client.signUp.email({
    email,
    password,
    name: (name || '').trim() || email.split('@')[0],
  }));
  return { email, emailVerified: !!(r && r.user && r.user.emailVerified) };
}

// 主动发码 / 重发（type ∈ 'email-verification' | 'sign-in' | 'forget-password'）。
// 同账号 2 次发码最小间隔默认 60s（MOOX_OTP_RESEND_COOLDOWN_SECONDS），冷却内重复请求 429。
// SDK 动作：emailOtp.sendVerificationOtp → POST /email-otp/send-verification-otp。

// 网络不可达时 SDK 只抛 "Failed to fetch"，看不出连的是哪个地址——统一补上地址与检查点。
async function netHint(e) {
  const msg = String((e && e.message) || e || '');
  if (!/Failed to fetch|NetworkError|Load failed|Network request failed/i.test(msg)) return e;
  let base = '';
  try { base = (await getSettings()).accountServer || ''; } catch { /* 无设置可用 */ }
  const out = new Error(`${base || '(未配置服务器)'} — ` +
    '请检查「设置 → 云服务 / 服务器」的地址，并确认服务端已启动（本机默认 http://127.0.0.1:8787）| ' +
    'Check the server address in Settings > Cloud and make sure the server is running (default http://127.0.0.1:8787)');
  out.cause = e;
  return out;
}

export async function sendVerificationOtp(email, type = 'email-verification') {
  email = (email || '').trim().toLowerCase();
  const client = await getClient();
  if (!validEmail(email)) throw new Error(errMsg('err.auth.badEmail'));
  try { return unwrapSdk(await client.emailOtp.sendVerificationOtp({ email, type })); } catch (e) { throw await netHint(e); }
}

// 第 3 步：验证码验证成功即建立会话（autoSignInAfterVerification），响应携带 token。
// SDK 动作：emailOtp.verifyEmail → POST /email-otp/verify-email。
export async function verifyEmail({ email, otp } = {}) {
  email = (email || '').trim().toLowerCase();
  const client = await getClient();
  if (!email || !otp) throw new Error(errMsg('err.auth.needOtp'));
  let r; try { r = unwrapSdk(await client.emailOtp.verifyEmail({ email, otp: (otp || '').trim() })); } catch (e) { throw await netHint(e); }
  if (!r || !r.token) throw httpErr(500, errMsg('err.auth.verifyFail'));
  await setSession({ email, token: r.token, ...(r.user && r.user.id != null ? { uid: String(r.user.id) } : {}), loginAt: now(), mode: 'remote' });
  return { email, mode: 'remote' };
}

// ---------------- 登录 / 登出 / 会话 ----------------

export async function login({ email, password } = {}) {
  email = (email || '').trim().toLowerCase();
  // getSettings 先于校验：errMsg 语言缓存随其刷新（SW 冷启动后的首个请求也拿到正确语言）
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  if (!email || !password) throw new Error(errMsg('err.auth.needInput'));
  // SDK 动作：signIn.email → POST /sign-in/email
  const client = await getClient();
  let r; try { r = unwrapSdk(await client.signIn.email({ email, password })); } catch (e) { throw await netHint(e); }
  if (!r || !r.token) throw httpErr(500, errMsg('err.auth.verifyFail'));
  await setSession({ email, token: r.token, ...(r.user && r.user.id != null ? { uid: String(r.user.id) } : {}), loginAt: now(), mode: 'remote' });
  return { email, mode: 'remote' };
}

// 验证码免密登录（B40，better-auth emailOTP 插件 signInEmailOTP 端点，CONTRACT §3.16）：
// sendVerificationOtp(email, 'sign-in') 发码（与注册/找回同一 MailProvider 与冷却限流）→
// signIn.emailOtp({email, otp}) 验码换会话令牌。响应携带 token（与密码登录同一口径），立即落盘。
// 未注册邮箱/错误码/过期码由 SDK 抛 apiError 归一错误（err.mxCode 可分支，文案双语）。
export async function signInEmailOtp({ email, code } = {}) {
  email = (email || '').trim().toLowerCase();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  if (!email || !code) throw new Error(errMsg('err.auth.needInput'));
  const client = await getClient();
  const r = unwrapSdk(await client.signIn.emailOtp({ email, otp: String(code) }));
  if (!r || !r.token) throw httpErr(500, errMsg('err.auth.verifyFail'));
  await setSession({ email, token: r.token, ...(r.user && r.user.id != null ? { uid: String(r.user.id) } : {}), loginAt: now(), mode: 'remote' });
  return { email, mode: 'remote' };
}

export async function logout() {
  // 尽力吊销服务端当前会话（sign-out）：网络或 HTTP 失败时仍执行本地登出（保留原登出可用性），
  // 但返回值明确告诉调用方服务端吊销是否成功（供「勾选清除本机数据」判断服务端前置是否达成）。
  let serverOk = true;
  try {
    const client = await getClient();
    const r = await client.signOut();
    if (r && (r.error || (r.data && r.data.success === false))) serverOk = false;
  } catch {
    serverOk = false;
  }
  await storageRemove(SESSION_KEY);
  await bumpAccountEpoch();
  return serverOk;
}

// 清除本地会话（不请求服务端）：SW 侧 401 统一走 err.kind 清会话回登录引导时使用
export async function clearLocalSession() {
  await storageRemove(SESSION_KEY);
  await bumpAccountEpoch();
}

// 与 common.js getAccountSession 共用 client-core/session-store.js 同一读取实现（P-117 破环，口径唯一）
const _getSessionImpl = createSessionGetter({ storageGet, decryptSecret });
export async function getSession() {
  return _getSessionImpl();
}

// 注意：返回的 session.token 已解密为明文（requireSession 也走这里）。
// 曾经的 bug：requireSession 直接读 storage 返回 enc:v1 信封，同步请求把它当
// Bearer 发出去，远程同步必然 401——后端联调时才发现。
export async function requireSession() {
  const session = await getSession();
  if (!session || !session.token) throw Object.assign(new Error(errMsg('err.auth.needLogin')), { errcode: 401 });
  return session;
}

// ---------------- 找回密码（两步邮箱验证码，替代安全问题域；成功即吊销全部会话） ----------------

// 第 1 步：请求找回验证码（限流同 OTP 桶：3 次/10min/账号 + 10/h/IP）。
// SDK 动作：emailOtp.requestPasswordReset → POST /email-otp/request-password-reset
//（注意不是核心端点 /request-password-reset——服务端未启用链接式找回，须走 OTP 插件路由）。
export async function requestPasswordReset(email) {
  email = (email || '').trim().toLowerCase();
  const client = await getClient();
  if (!validEmail(email)) throw new Error(errMsg('err.auth.badEmail'));
  return unwrapSdk(await client.emailOtp.requestPasswordReset({ email }));
}

// 第 2 步：验证码 + 新密码 → 重置成功即吊销该账号全部会话（旧设备全部失效）。
// SDK 动作：emailOtp.resetPassword → POST /email-otp/reset-password（请求体字段为 password）。
export async function resetPassword({ email, otp, newPassword } = {}) {
  email = (email || '').trim().toLowerCase();
  if (!validPassword(newPassword)) throw new Error(PWD_RULE_MSG());
  const client = await getClient();
  if (!email || !otp) throw new Error(errMsg('err.auth.needOtp'));
  await client.emailOtp.resetPassword({ email, otp: (otp || '').trim(), password: newPassword });
  return true;
}

// ---------------- 修改密码（响应携带轮换后的新 token，必须立即落盘） ----------------

// 服务端语义（CONTRACT §3.9）：当前会话令牌轮换（响应新 token，旧 token 即刻失效）+
// 其余会话吊销（revokeOtherSessions:true，v1 同名语义保留）。
// SDK 动作：changePassword → POST /change-password。
export async function changePassword({ oldPassword, newPassword } = {}) {
  if (!oldPassword || !newPassword) throw new Error(errMsg('err.auth.needOldNew'));
  if (!validPassword(newPassword)) throw new Error(PWD_RULE_MSG());
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const client = await getClient();
  const r = unwrapSdk(await client.changePassword({
    currentPassword: oldPassword,
    newPassword,
    revokeOtherSessions: true,
  }));
  // 会话轮换：新 token 落盘（保留 email/loginAt/uid/mode），否则后续一切请求 401
  if (r && r.token) {
    const nextUid = (r.user && r.user.id !== undefined && r.user.id !== null && String(r.user.id) !== '')
      ? String(r.user.id)
      : (session.uid !== undefined && session.uid !== null && String(session.uid) !== '' ? String(session.uid) : '');
    await setSession({
      email: session.email,
      token: r.token,
      ...(nextUid ? { uid: nextUid } : {}),
      loginAt: session.loginAt || now(),
      mode: session.mode || 'remote',
    });
  }
  return true;
}

// ---------------- 设备与会话管理 ----------------

// 活跃会话列表。令牌治理后（服务端 R1-product P1-2 修复）列表项**不再回显 token 原值**：
// {id, ipAddress, userAgent, createdAt, updatedAt, expiresAt, current}，current 由服务端
// 比对请求会话直接标注，客户端不再用 get-session 哈希自算（旧契约废止，CONTRACT §3.6/§3.7）。
// SDK 动作：listSessions → GET /list-sessions。
export async function listSessions() {
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const client = await getClient();
  const list = unwrapSdk(await client.listSessions());
  return (Array.isArray(list) ? list : [])
    .map((s) => Object.assign({}, s, { current: s.current === true }));
}

// 吊销单个会话：请求体 {id: sessionId}——列表项已无 token 原值；服务端对本人会话做
// id→token 桥接（非本人/未知 id 走 better-auth 400，不泄露存在性，CONTRACT §3.7）。
// SDK 动作：revokeSession → POST /revoke-session。
export async function revokeSession({ id } = {}) {
  if (!id) throw new Error(errMsg('err.auth.badReq'));
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const client = await getClient();
  await client.revokeSession({ id });
  return { revoked: 1 };
}

// 吊销除当前外的全部会话（「登出其他设备」保留当前会话；若需含当前全部登出走 signOut 服务端吊销 + 本地登出）。
// 契约 §3.8：POST /revoke-other-sessions 保留当前会话；/revoke-sessions 会连当前会话一起吊销（不能用 SDK revokeSessions）。
export async function revokeOtherSessions() {
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  await sdkFetch(accountServer.replace(/\/$/, '') + AUTH_BASE + '/revoke-other-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  return true;
}

// ---------------- 注销账号（级联语义：快照/AI 会话与用量/订阅/登录会话全删，订单匿名化保留） ----------------

// SDK 动作：deleteUser → POST /delete-user（级联删除服务端全部会话）。
export async function deleteAccount({ password } = {}) {
  if (!password) throw new Error(errMsg('err.auth.needPwdConfirm'));
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const client = await getClient();
  await client.deleteUser({ password });
  // 注销级联删除服务端全部会话：本地会话直接清除（无需再调 sign-out）
  await storageRemove(SESSION_KEY);
  await bumpAccountEpoch();
  return true;
}

// ---------------- 用量 / 登录态探测（/api/v2/me/usage 合并响应） ----------------

// 合并旧 usage + subscription 一次性返回（02 §4.2）；无凭据/凭据无效 401——
// 登录态探测以此为准（get-session 无效凭据返回 200+null，不能当 401 用）。
// 非 better-auth 端点：保留旧 remote() 直连。
export async function getUsage() {
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  return remote(accountServer, '/api/v2/me/usage', { token: session.token, timeoutMs: 8000 });
}

// ---------------- 订阅（v2：plans 公开；orders 为登录态） ----------------

// 公开端点（无需登录，门户页同源）；S1 未实现该域时 404/501 → 调用方降级为内置方案卡
export async function getPlans() {
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  return remote(accountServer, '/api/v2/plans', { timeoutMs: 8000 });
}

// 下单（02 §4.2：同 v1 语义，订单 id 加随机段不可枚举）。响应 {order:{id,status,amount,
// channel,plan,period,payUrl,qrContent,expiresAt[,sandboxToken]}}；sandboxToken 为
// SandboxGateway 下发的一次性支付令牌（真实支付驱动上线后无此字段）。
// A-107 / order_idempotency：可选第 4 参 opts（字符串 clientRequestId 或 { clientRequestId }），
// 符合 ^[A-Za-z0-9_-]{1,64}$ 时随请求体上送（服务端对同 user + clientRequestId 幂等返回原订单）。
export async function createOrder(plan, period, channel, opts) {
  const session = await requireSession();
  const { accountServer } = await getSettings();
  if (!accountServer) throw noServerError();
  const clientRequestId = typeof opts === 'string' ? opts : (opts && opts.clientRequestId);
  const body = { plan, period, channel: channel || 'wechat' };
  if (typeof clientRequestId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(clientRequestId)) {
    body.clientRequestId = clientRequestId;
  }
  return remote(accountServer, '/api/v2/orders',
    { method: 'POST', body, token: session.token });
}
