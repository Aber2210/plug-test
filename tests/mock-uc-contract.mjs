// Moox B39 mock 契约冒烟服务端：按 server/CONTRACT.md §11（权益模型）+ §12（Hyperswitch）
// 形状返回最小可用响应，供 tests/e2e-b39-uc-dashboard.ps1 驱动扩展页断言——
//   · GET /api/v2/me/usage   → entitlements + usage（§11.3 用量视图）+ 旧字段（snapshots/tokens/...）
//   · GET /api/v2/plans      → plans[free|pro].entitlements + paymentChannels（§9.1/§11.4）
//   · POST /api/v2/orders    → payKind=external（Hyperswitch 托管收银页，无 sandboxToken）
//   · GET  /api/v2/orders/:id → 下单 4s 后翻 paid（供轮询断言「支付成功」分支）
//   · POST /api/v2/auth/sign-in/email → limit@test.dev 返回 403 DEVICE_LIMIT_EXCEEDED（平铺形状，§11.2 执行点 2）
//   · POST /api/v2/auth/email-otp/send-verification-otp → 任意 email/type（含 sign-in）恒 200 {success:true}（§3.2/§3.16 枚举安全）
//   · POST /api/v2/auth/sign-in/email-otp → 6 位 otp 即 200 {redirect,token,user}（同 sign-in/email 形状，§3.16）；缺参/非 6 位 → 400 INVALID_OTP
//   · POST /api/v2/sync      → 403 SYNC_NOT_IN_PLAN（§11.2 执行点 3）
//   · PUT  /api/v2/ai/sessions/:id → 413 CAPACITY_EXCEEDED（体含 used/limit，§11.2 执行点 4）
//   · GET  /api/v2/auth/list-sessions → 固定两条会话（服务端标注 current），无 token 字段（§3.6 令牌治理后形状）
//   · POST /api/v2/auth/revoke-session → 双参桥接：{id}/{token} 命中即 200 {status:true} 并移除；未知 → 400 VALIDATION_ERROR（§3.7）
//   · POST /api/v2/auth/sign-up/email → 域名 blocked.test 403 DOMAIN_NOT_ALLOWED（§3.17 域名管控被拒分支）；其余 200 {token:null,user}（§3.1）
// 用法: node tests/mock-uc-contract.mjs <port>
import http from 'node:http';

const port = Number(process.argv[2] || 9761);
const TOKEN = 'mock-tok-1';
const ORDER_ID = 'MXMOCK1-EXTERNAL';
const ORDER_PAY_URL = 'https://pay.mock.example/checkout/pay_abc123';

let orderPaidAfter = Number.MAX_SAFE_INTEGER;   // 下单 4s 后翻 paid
const order = {
  id: ORDER_ID, plan: 'pro', period: 'month', amount: 9.9, amountCents: 990, currency: 'CNY',
  channel: 'wechat', status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 15 * 60000,
  payUrl: ORDER_PAY_URL, payKind: 'external',
};

const FREE_ENT = { aiSummariesDaily: 30, devices: 2, syncTabs: false, syncReadlater: false, capacityBytes: 10485760 };
const PRO_ENT = { aiSummariesDaily: 300, devices: 10, syncTabs: true, syncReadlater: true, capacityBytes: 1073741824 };

// ---- 设备会话表（CONTRACT §3.6/§3.7，令牌治理 R1-product P1-2 后契约） ----
// 列表项形状严格照 §3.6 实测：{id, ipAddress, userAgent, createdAt, updatedAt, expiresAt, userId}
// —— **不含 token 字段**（00 §四红线 2：响应体不得出现会话令牌明文）；「是否当前会话」由
// 服务端比对 Bearer 请求会话实时标注 current 布尔，客户端不再自算（旧 get-session 哈希口径废止）。
// 内部 token 映射仅供 {token} 兼容形态吊销命中（§3.7 双参桥接），永不透出。
// 可变（let）：revoke-session 命中即从表移除，e2e 断言「吊销后列表少一条」。
let sessions = [
  {
    id: 'sess-cur', ipAddress: '127.0.0.1', userAgent: 'Moox/5.0 (mock this-device)',
    createdAt: '2026-11-04T09:00:00.000Z', updatedAt: '2026-11-04T09:30:00.000Z',
    expiresAt: '2026-12-01T13:17:11.532Z', userId: 'u1',
    token: TOKEN,   // = mock-tok-1：与 B 步注入的 kt_session 同源 → 标注 current:true
  },
  {
    id: 'sess-2', ipAddress: '192.168.1.42', userAgent: 'Moox/5.0 (mock other-device)',
    createdAt: '2026-11-03T18:00:00.000Z', updatedAt: '2026-11-04T08:00:00.000Z',
    expiresAt: '2026-12-01T13:17:11.532Z', userId: 'u1',
    token: 'mock-tok-sess-2',   // 另一台设备的会话令牌（仅内部映射用）
  },
];

const usage = () => {
  // R1-visual #16 联动：订单翻 paid 后权益即时切 pro（支付成功弹层后面的看板/订阅管理
  // 在 onPaid 刷新时就能看到 Pro，不再「弹层说已生效、背景还是 Free」的自相矛盾画面）
  const paid = orderPaidAfter !== Number.MAX_SAFE_INTEGER && Date.now() > orderPaidAfter;
  return {
    user: { id: 'u1', email: 'mock@test.dev', name: 'Mock', emailVerified: true, createdAt: 1690000000 },
    plan: paid ? 'pro' : 'free', planName: paid ? 'Pro' : 'Free', status: 'active',
    periodEnd: paid ? Date.now() + 30 * 86400000 : 0,
    ai: { daily: true, date: '2026-11-04', used: 12, quota: paid ? 300 : 30 },
    features: { aiAssistant: true },
    entitlements: paid ? PRO_ENT : FREE_ENT,
    usage: { aiUsedToday: 12, devicesActive: 1, bytesUsed: 2621440 },
    tokens: 1,
    aiSessions: { count: 3, bytes: 1048576 },
    snapshots: { count: 2, bytes: 1572864 },
    davBytes: 0,
    quotaBytes: paid ? PRO_ENT.capacityBytes : 10485760,
    paymentChannels: ['wechat', 'alipay'],
    createdAt: 1690000000,
    serverVersion: 'mock-5.0.0',
  };
};

const plans = () => ({
  plans: {
    free: { name: 'Free', price: { month: 0, year: 0 }, entitlements: FREE_ENT },
    pro: { name: 'Pro', price: { month: 9.9, year: 99 }, entitlements: PRO_ENT },
  },
  paymentChannels: ['wechat', 'alipay'],
});

const json = (res, status, body) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-lang, x-sandbox-token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(body));
};

const authed = (req) => (req.headers.authorization || '') === `Bearer ${TOKEN}`;

const server = http.createServer((req, res) => {
  const url = (req.url || '').split('?')[0];
  if (req.method === 'OPTIONS') return json(res, 204, {});
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    // ---- §3.17 注册域名管控（黑名单被拒分支）：域名 blocked.test 的注册 → 403 DOMAIN_NOT_ALLOWED ----
    // 形状照真实服务端（routes/auth.ts 手拼）：自封装 {error:{code,kind,message}}，message 双语含被拒域名
    //（mock 固定中文；真实服务端随 X-Lang 协商）。其余邮箱照 §3.1 注册 200 合成 + token:null（不建会话）。
    if (url === '/api/v2/auth/sign-up/email' && req.method === 'POST') {
      let email = '';
      try { email = String((JSON.parse(body || '{}').email) || '').trim().toLowerCase(); } catch { /* 缺参走 200 空邮箱 */ }
      const domain = email.lastIndexOf('@') >= 0 ? email.slice(email.lastIndexOf('@') + 1) : '';
      if (domain === 'blocked.test') {
        return json(res, 403, { error: { code: 'DOMAIN_NOT_ALLOWED', kind: 'signup', message: `该邮箱域名不允许注册：${domain}` } });
      }
      return json(res, 200, { token: null, user: { email } });
    }
    // ---- better-auth 平铺形状（/api/v2/auth/**，CONTRACT §1 第二行） ----
    if (url === '/api/v2/auth/sign-in/email' && req.method === 'POST') {
      let email = '';
      try { email = (JSON.parse(body || '{}').email || '').toLowerCase(); } catch { /* 忽略 */ }
      if (email === 'limit@test.dev') {
        // 权益执行点 2：设备数上限（平铺 {message,code}，message 自带 used/limit）
        return json(res, 403, { message: '当前方案设备数已达上限（2/2），请先退出其他设备或升级 Pro', code: 'DEVICE_LIMIT_EXCEEDED', kind: 'plan' });
      }
      return json(res, 200, { redirect: null, token: TOKEN, user: { id: 'u1', email: 'mock@test.dev', name: 'Mock', emailVerified: true } });
    }
    // ---- 验证码免密登录两步（CONTRACT §3.16，B40 emailOTP signInEmailOTP） ----
    // 第 1 步发码：type ∈ 'sign-in' | 'email-verification' | 'forget-password'（§3.2）。
    // mock 不区分 type（真实服务端 sign-in 型才投递登录码，其余型发验证码；未注册邮箱亦 200
    // 不泄露存在性）——任意 email/type 恒 200 {success:true}，冷却限流由真实服务端负责。
    if (url === '/api/v2/auth/email-otp/send-verification-otp' && req.method === 'POST') {
      return json(res, 200, { success: true });
    }
    // 第 2 步验码换令牌：6 位 otp 即 200（返回形状与 §3.4 sign-in/email 三键完全一致，
    // 插件端只取 token/user）；otp 缺失或非 6 位 → better-auth 平铺 400 INVALID_OTP（§3.16）。
    // 注：真实服务端对未注册邮箱/错误/过期码同码 400 不泄露存在性（disableSignUp:true）。
    if (url === '/api/v2/auth/sign-in/email-otp' && req.method === 'POST') {
      let otp = '';
      try { otp = String((JSON.parse(body || '{}').otp) || ''); } catch { /* 缺参走 400 */ }
      if (!/^\d{6}$/.test(otp)) return json(res, 400, { message: 'Invalid OTP', code: 'INVALID_OTP' });
      return json(res, 200, { redirect: null, token: TOKEN, user: { id: 'u1', email: 'mock@test.dev', name: 'Mock', emailVerified: true } });
    }
    if (url === '/api/v2/auth/get-session') {
      if (!authed(req)) return json(res, 200, null);   // 契约：无效凭据 200 + null
      return json(res, 200, { session: { token: TOKEN, expiresAt: new Date(Date.now() + 86400000).toISOString() }, user: { id: 'u1', email: 'mock@test.dev' } });
    }
    // ---- 设备会话：列表（§3.6，令牌治理后无 token 字段 + 服务端标注 current） ----
    if (url === '/api/v2/auth/list-sessions' && req.method === 'GET') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录或登录已过期' } });
      // 形状照 §3.6 实测键序：id/ipAddress/userAgent/createdAt/updatedAt/expiresAt/userId/current
      // current 由服务端比对 Bearer 会话实时标注；token 字段恒不存在（脱构后不透传）
      return json(res, 200, sessions.map(({ token, ...rest }) => ({ ...rest, current: token === TOKEN })));
    }
    // ---- 设备会话：吊销（§3.7 双参桥接：{id} 新口径 / {token} 原生兼容形态） ----
    if (url === '/api/v2/auth/revoke-session' && req.method === 'POST') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { /* 非法 JSON 走下方 VALIDATION_ERROR */ }
      // {id}：命中 mock 会话表即吊销（真实服务端在此对本人会话做 id→token 桥接）；
      // {token}：兼容形态按内部映射同样处理。两者命中语义一致：200 {status:true} 并移除。
      let hit = -1;
      if (parsed.id != null) hit = sessions.findIndex((s) => s.id === parsed.id);
      else if (parsed.token != null) hit = sessions.findIndex((s) => s.token === parsed.token);
      // 查无此会话/非本人 → better-auth 原生校验 400 VALIDATION_ERROR（不泄露存在性，§3.7）
      if (hit < 0) {
        const field = parsed.id == null && parsed.token != null ? 'body.token' : 'body.id';
        return json(res, 400, { message: `[${field}] Invalid input: 会话不存在或不属于当前用户`, code: 'VALIDATION_ERROR' });
      }
      sessions.splice(hit, 1);
      return json(res, 200, { status: true });
    }
    // ---- 设备会话：吊销全部其他（§3.8 revoke-other-sessions：保留当前会话） ----
    if (url === '/api/v2/auth/revoke-other-sessions' && req.method === 'POST') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录或登录已过期' } });
      for (let i = sessions.length - 1; i >= 0; i -= 1) {
        if (sessions[i].token !== TOKEN) sessions.splice(i, 1);
      }
      return json(res, 200, { status: true });
    }
    // ---- 用量视图（§11.3） ----
    if (url === '/api/v2/me/usage') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录或登录已过期' } });
      return json(res, 200, usage());
    }
    // ---- 方案目录（§9.1/§11.4） ----
    if (url === '/api/v2/plans') return json(res, 200, plans());
    // ---- 下单（§12.2 external 流） ----
    if (url === '/api/v2/orders' && req.method === 'POST') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
      orderPaidAfter = Date.now() + 4000;   // 4s 后轮询翻 paid
      return json(res, 201, { order });
    }
    if (url === '/api/v2/orders/' + ORDER_ID) {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
      return json(res, 200, { order: { ...order, status: Date.now() > orderPaidAfter ? 'paid' : 'pending' } });
    }
    // ---- 权益执行点 3/4：同步门控与容量 ----
    if (url === '/api/v2/sync') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
      return json(res, 403, { error: { code: 'SYNC_NOT_IN_PLAN', kind: 'plan', message: '当前方案不含云同步权益，升级 Pro 解锁标签页与稍后读同步' } });
    }
    if (url.startsWith('/api/v2/ai/sessions') && req.method === 'PUT') {
      if (!authed(req)) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
      return json(res, 413, { error: { code: 'CAPACITY_EXCEEDED', kind: 'plan', message: '云端容量已用满' }, used: 3072, limit: 2048 });
    }
    if (url === '/api/v2/health') return json(res, 200, { status: 'ok', version: 'mock-5.0.0' });
    return json(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' } });
  });
});

server.listen(port, '127.0.0.1', () => console.log('[mock-uc] listening on http://127.0.0.1:' + port));
