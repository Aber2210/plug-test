// 用户中心（v5 重写）：未登录 = 登录 / 注册 / 找回三 tab（邮箱验证码认证旅程，01 §5.1）；
// 已登录 = 数据看板式五分区（B39 改版）：左侧竖向导航（总览 / 订阅管理 / 账号安全 / 数据与同步 /
// 危险操作——「订阅与用量」升级为「订阅管理」并前移），右侧内容区；≤760px 侧栏折叠为顶部横向 tab，
// 导航状态记忆在 sessionStorage（mxUcSec）。
// 总览看板：四张权益卡（AI 总结 / 设备 / 云同步 / 容量，uc-bar 三色阈值 <80 accent / ≥80 橙 / 100 红）
// + 当前方案徽标行；权益数据一次取自 /api/v2/me/usage 的 entitlements + usage（CONTRACT §11.3）。
// 订阅管理页：当前等级卡 + 权益用量明细 + 去升级按钮 → 弹出式订阅页（方案双列对照 / 月年切换 /
// 渠道选择 → 确认下单）；支付双流：payKind=cashier 走沙箱收银台对话框，payKind=external
// 打开 Hyperswitch 托管收银页 + 订单轮询（CONTRACT §12.2）。
// 认证契约 server/CONTRACT.md：注册=建号自动发码→verify 拿 token；找回=OTP 两步（吊销全会话）；
// 安全问题 / 邀请码 / 本机账号域已按 00 裁决 #1/#3 整体移除。
// 「未登录 = 纯本地」：未配置服务器时首屏仅显示配置引导，无本地注册表单（01 P0-2）。
import { el, applyThemeV2, toast, unwrap, sendMsg, fmtTime, renderHeader, t, getLang, paintSseStatus, confirmDialog, promptDialog } from './ui.js';
import { getSettings, saveSettings, storageGet, storageSet, openDb, KEPTAB_STORE, watchRemoteSync, MOOX_BETA, httpFetch, fmtBytes,
         rlContentClear } from './common.js';
import { newClientRequestId, MSG_TIMEOUTS } from '../client-core/timeouts.js';

const field = (label, input) => el('div', { class: 'kt-field' }, el('label', {}, label), input);

// 提交按钮统一 busy 态：请求期间禁用 + loading 文案，防双击重复注册/登录/改密
const busy = async (btn, fn) => {
  if (btn.disabled) return;
  const orig = btn.textContent;
  btn.disabled = true; btn.textContent = t('common.processing');
  try { await fn(); } finally { btn.disabled = false; btn.textContent = orig; }
};

// 密码强度（注册/找回表单实时提示）：≥8 位且字母+数字 = 中；再加 12 位以上或特殊字符 = 强。
// 与 auth.js validPassword 同口径，但这里是提示不拦截（拦截在提交校验）。
const pwdScore = (p) => {
  const s = p || '';
  let n = 0;
  if (s.length >= 8) n++;
  if (/[a-zA-Z]/.test(s) && /\d/.test(s)) n++;
  if (s.length >= 12 || /[^a-zA-Z0-9]/.test(s)) n++;
  return n; // 0-1 弱 / 2 中 / 3 强
};
const paintStrength = (pwdInput, hintEl) => {
  const v = pwdInput.value || '';
  if (!v) { hintEl.textContent = ''; hintEl.style.color = ''; return; }
  const score = pwdScore(v);
  const label = score >= 3 ? t('acct.strength.strong') : score === 2 ? t('acct.strength.medium') : t('acct.strength.weak');
  hintEl.textContent = t('acct.strength', label);
  // 三色走令牌（R1-visual #14）：不在 JS 里散落硬编码 hex
  hintEl.style.color = score >= 3 ? 'var(--ok)' : score === 2 ? '' : 'var(--danger)';
};

// 验证码发送倒计时（服务端发码冷却默认 60s）：按钮置禁用并显示剩余秒数
const bindCooldown = (btn, seconds = 60) => {
  let left = 0, timer = 0;
  const paint = () => {
    if (left > 0) { btn.textContent = t('acct.resendIn', left); left--; }
    else { clearInterval(timer); btn.disabled = false; btn.textContent = t('acct.sendCode'); }
  };
  return {
    start() { left = seconds; btn.disabled = true; paint(); timer = setInterval(paint, 1000); },
    stop() { clearInterval(timer); btn.disabled = false; btn.textContent = t('acct.sendCode'); },
    active: () => left > 0,   // 冷却进行中（外层 finally 不得抢先恢复按钮可用）
  };
};

// ---------------- 权益看板共享渲染（B39 数据看板改版） ----------------
// 进度条三色阈值（UI 规范）：<80 accent / ≥80 橙 / 100 红——色值收进 --warn/--danger
// 令牌（R1-visual #14），亮暗主题由 ui.css :root 统一供值
const barColor = (pct) => (pct >= 100 ? 'var(--danger)' : pct >= 80 ? 'var(--warn)' : 'var(--accent)');
const entBar = (pct) => el('div', { class: 'uc-bar' }, el('div', { style: `height:100%;width:${pct}%;background:${barColor(pct)}` }));

// 权益五项清单（当前等级卡 / 弹出订阅页方案卡共用）：五项 = aiSummariesDaily / devices /
// syncTabs / syncReadlater / capacityBytes（CONTRACT §11.1）；缺省项显示 —
const entRows = (ent) => {
  const e = ent || {};
  const inc = (v) => (v ? t('acct.ent.included') : t('acct.ent.excluded'));
  return [
    [t('acct.ent.name.ai'), e.aiSummariesDaily != null ? t('acct.ent.val.ai', e.aiSummariesDaily) : '—'],
    [t('acct.ent.name.devices'), e.devices != null ? t('acct.ent.val.devices', e.devices) : '—'],
    [t('acct.ent.name.syncTabs'), e.syncTabs != null ? inc(e.syncTabs) : '—'],
    [t('acct.ent.name.syncReadlater'), e.syncReadlater != null ? inc(e.syncReadlater) : '—'],
    [t('acct.ent.name.capacity'), e.capacityBytes != null ? fmtBytes(e.capacityBytes) : '—'],
  ];
};
const entListBox = (ent) => {
  const box = el('div', { class: 'uc-entlist' });
  for (const [k, v] of entRows(ent)) {
    box.append(el('div', { class: 'row' }, el('span', { class: 'k' }, k), el('span', { class: 'v' }, String(v))));
  }
  return box;
};

// 可点击权益卡（总览看板）：整卡可点跳转目标分区/页面，支持键盘 Enter/Space
const entCard = (title, value, hint, barPct, onClick, extra) => {
  const c = el('div', { class: 'uc-ent', role: 'button', tabindex: '0' },
    el('div', { class: 't' }, title, extra || null),
    el('div', { class: 'v' }, value),
    hint ? el('div', { class: 'h' }, hint) : null);
  if (barPct != null) c.append(entBar(barPct));
  const go = () => onClick && onClick();
  c.addEventListener('click', go);
  c.addEventListener('keydown', (e) => { if (e.target !== c) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  return c;
};

async function main() {
  const root = document.getElementById('root');
  root.innerHTML = '';
  document.title = t('title.account');
  root.append(renderHeader('account', () => main().then(() => {})), el('main', { class: 'kt-main', id: 'main' }),
    el('footer', { class: 'kt-footer' }, el('div', { class: 'inner' }, t('footer.account', new Date().getFullYear()))));
  const mainEl = document.getElementById('main');
  // A-12 / A-107：auth.session 走 SW 往返，SW 未响应时不会永久挂起——sendMsg 按分级超时
  // （只读 MSG_TIMEOUTS.readMs = 15s，且 coldMiss 最多自动重发 1 次），超时后渲染「无法连接」而非干等。
  let session = null;
  try {
    session = unwrap(await sendMsg('auth.session'));
  } catch (e) {
    renderOffline(mainEl);
    return;
  }
  if (session) await renderCenter(mainEl, session);
  else await renderAuth(mainEl);
  applyThemeV2((await getSettings()).mxTheme);
  // 服务端实时同步通知（B5）：登录 + 自动同步开启时在线跟随
  watchRemoteSync();
}

// A-12：SW 无响应/超时的兜底页（不是错误码页，给出可执行的下一步）
function renderOffline(mainEl) {
  mainEl.innerHTML = '';
  mainEl.append(el('div', { class: 'kt-card mx-offline-card', style: 'max-width:40rem;margin:0 auto;text-align:center' },
    el('h3', {}, t('acct.offline.title')),
    el('p', { class: 'kt-hint' }, t('acct.offline.desc')),
    el('button', {
      class: 'kt-btn primary', type: 'button',
      onclick: () => main().then(() => {}),
    }, t('acct.offline.retry'))));
}

// A-11：局部错误态 + 重试。用量/会话这类附属接口失败时，只让该区块可重试，
// 不再整页刷新，也不静默空白。
function inlineRetry(box, errText, onRetry) {
  box.innerHTML = '';
  const btn = el('button', { class: 'kt-btn', type: 'button' }, t('common.retry'));
  btn.addEventListener('click', () => { btn.disabled = true; onRetry(); });
  const p = el('p', { class: 'kt-msg error' }, (errText || t('common.fail', '')) + ' ');
  p.append(btn);
  box.append(p);
}

// ---------------- 待审批账号（403 ACCOUNT_PENDING，pending_journey 契约） ----------------
// 会话探测（auth.session）仍返回会话，但 /me/usage、下单、AI、同步等业务端点统一 403 ACCOUNT_PENDING。
// 前端识别 mxCode/code === 'ACCOUNT_PENDING' 渲染专属引导卡：明确「账号已注册，待管理员审核」，
// 提供「刷新状态」（手动单次重新检测，不做无限轮询）与「退出登录」，不渲染互相矛盾的权益 403/200 碎片。
function isAccountPending(e) {
  if (!e) return false;
  if (e.mxCode === 'ACCOUNT_PENDING' || e.code === 'ACCOUNT_PENDING') return true;
  const m = String(e.message || e.errmsg || '');
  return /ACCOUNT_PENDING|账号待管理员审批|待管理员审核|pending approval/i.test(m);
}

function renderPendingAccount(mainEl, session) {
  if (!mainEl) return;
  if (mainEl.dataset.pendingView === '1') return;   // 多个并发请求同时 403 只渲染一次
  mainEl.dataset.pendingView = '1';
  mainEl.innerHTML = '';
  const en = getLang() === 'en';
  const txt = (zh, enText) => (en ? enText : zh);
  const stateHint = el('p', { class: 'kt-hint', style: 'margin-top:.6rem' }, txt('审核通过前不会重复自动请求，可点击下方按钮手动刷新状态。', 'Status is not polled automatically. Use the button below to check manually.'));
  const refreshBtn = el('button', { class: 'kt-btn primary', type: 'button' }, txt('刷新审核状态', 'Refresh status'));
  refreshBtn.addEventListener('click', async () => {
    if (refreshBtn.disabled) return;
    refreshBtn.disabled = true;
    const orig = refreshBtn.textContent;
    refreshBtn.textContent = t('common.syncing');
    try {
      unwrap(await sendMsg('subscription.get', undefined, { timeout: MSG_TIMEOUTS.readMs }));
      // 已能通过业务接口：清理标记并重新进入用户中心
      delete mainEl.dataset.pendingView;
      await main();
      return;
    } catch (e) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = orig;
      if (!isAccountPending(e)) {
        delete mainEl.dataset.pendingView;
        await main();
        return;
      }
      stateHint.textContent = txt('当前仍处于待管理员审核状态，请耐心等待或联系管理员。', 'Your account is still pending administrator approval.');
    }
  });
  const logoutBtn = el('button', { class: 'kt-btn', type: 'button' }, t('acct.logout'));
  logoutBtn.addEventListener('click', async () => {
    if (logoutBtn.disabled) return;
    logoutBtn.disabled = true;
    try { await sendMsg('auth.logout'); } catch { /* 尽力登出 */ }
    toast(t('toast.logoutOk'), 'ok');
    delete mainEl.dataset.pendingView;
    await main();
  });
  const card = el('div', {
    class: 'kt-card mx-pending-card',
    'data-testid': 'account-pending',
    style: 'max-width:40rem;margin:0 auto;text-align:center;padding:2rem 1.6rem',
  },
    el('h3', { style: 'margin-top:0' }, txt('账号已注册，待管理员审核', 'Account registered — pending administrator approval')),
    session && session.email ? el('p', { class: 'kt-hint' }, session.email) : null,
    el('p', { class: 'kt-msg' }, txt(
      '您的账号已注册成功，当前处于待审核状态。管理员审批通过后即可使用 AI 助手、云同步与订阅服务。',
      'Your account has been created and is awaiting review. AI assistant, cloud sync and subscriptions will be available once an administrator approves your account.')),
    stateHint,
    el('div', { class: 'kt-row', style: 'justify-content:center;gap:.8rem;margin-top:1.2rem;flex-wrap:wrap' }, refreshBtn, logoutBtn));
  mainEl.append(card);
}

// ---------------- 未登录首屏 v3（2026-11-08 截图改版）：验证码登录（默认）/ 账号密码 双 tab + 内嵌注册/找回 ----------------
// 协议勾选（用户协议/隐私政策 → legal.html）；忘记密码在账号密码 tab 密码框正下方（内嵌两步找回）。
// 显式注册为内嵌面板（B40 禁隐式建号维持：仅手机号验证可自动建号，邮箱不允许）；找回同为内嵌两步。
async function renderAuth(mainEl) {
  mainEl.innerHTML = '';
  const settings = await getSettings();

  // P0-2 验收项：未配置服务器时仅显示登录/注册引导（指向设置页），无任何本地注册表单
  if (!settings.accountServer) {
    mainEl.append(
      el('div', { class: 'kt-card', style: 'max-width:40rem;margin:0 auto;text-align:center' },
        el('h3', {}, t('acct.uc.needServerTitle')),
        el('p', { class: 'kt-hint' }, t('acct.uc.needServer')),
        el('a', { class: 'kt-btn primary', href: '#/options?tab=data' }, t('acct.uc.goSetup'))),
      el('div', { class: 'kt-card', style: 'max-width:40rem;margin:1rem auto 0' },
        el('h3', {}, t('acct.about')),
        el('p', { class: 'kt-hint' }, t('acct.aboutLocal'))));
    return;
  }

  const msg = el('div', {});
  // 注意：各面板持有独立输入框。DOM 节点 append 到另一个面板会从原面板移走，
  // 共享节点会导致部分面板字段缺失（曾引发"邮箱格式不正确"假错误）。
  const mk = (ph, type = 'text') => el('input', { type, placeholder: ph });
  // 验证码登录 tab：邮箱 + 验证码
  const oEmail = mk('you@example.com', 'email');
  const oCode = mk(t('acct.otpPh'));
  // 账号密码 tab：邮箱 + 密码
  const pEmail = mk('you@example.com', 'email');
  const pPwd = mk(t('acct.pwdPh'), 'password');
  // 注册（内嵌流程）：邮箱 + 验证码 + 密码（≥8 位字母+数字）×2
  const rEmail = mk('you@example.com', 'email');
  const rCode = mk(t('acct.otpPh'));
  const rPwd = mk(t('acct.pwdPh'), 'password'), rPwd2 = mk(t('acct.pwdPh'), 'password');
  const rHint = el('div', { class: 'kt-hint', style: 'min-height:1.4rem' });
  rPwd.addEventListener('input', () => paintStrength(rPwd, rHint));
  // 找回（内嵌流程）：邮箱 + 验证码 + 新密码
  const sEmail = mk('you@example.com', 'email');
  const sCode = mk(t('acct.otpPh'));
  const sPwd = mk(t('acct.newPwdPh'), 'password');
  const sHint = el('div', { class: 'kt-hint', style: 'min-height:1.2rem' });
  sPwd.addEventListener('input', () => paintStrength(sPwd, sHint));

  // ---- 协议勾选（双 tab 各一份实例、状态互相同步；共同落 settings.legalAgreedV1）----
  // 链接指向扩展内置法务页（legal.html，初稿占位；发布后可经 config.json 切服务端托管 URL）
  const agreeRow = () => {
    const chk = el('input', { type: 'checkbox' });
    chk.checked = settings.legalAgreedV1 === true;
    const row = el('label', { class: 'mx-agree' }, chk,
      el('span', {}, t('acct.agreePre'),
        el('a', { href: 'legal.html?doc=terms', target: '_blank' }, t('acct.terms')),
        t('acct.agreeAnd'),
        el('a', { href: 'legal.html?doc=privacy', target: '_blank' }, t('acct.privacy'))));
    chk.addEventListener('change', async () => {
      settings.legalAgreedV1 = chk.checked;
      try { await saveSettings({ legalAgreedV1: chk.checked }); } catch { /* 勾选记忆失败不阻断登录 */ }
      document.querySelectorAll('.mx-agree input[type=checkbox]').forEach((c) => { if (c !== chk) c.checked = chk.checked; });
    });
    row._chk = chk;
    return row;
  };
  const agreeRows = [agreeRow(), agreeRow(), agreeRow()];   // 验证码登录 / 账号密码 / 注册 三面板各一份
  const agreeGuard = () => {
    if (agreeRows[0]._chk.checked) return true;
    toast(t('acct.agreeNeed'), 'error');
    for (const r of agreeRows) { r.classList.remove('shake'); void r.offsetWidth; r.classList.add('shake'); }
    return false;
  };

  const nav = el('div', { class: 'kt-tabs' });
  const panels = {};
  const activate = (id) => {
    nav.querySelectorAll('.kt-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
    Object.entries(panels).forEach(([pid, p]) => p.classList.toggle('hidden', pid !== id));
    // 找回流程隐藏 tab 条；register 作为并列可见 tab 保持 tab 条显示并高亮
    nav.classList.toggle('hidden', id === 'reset');
    msg.innerHTML = '';
  };
  const openRegisterPanel = (prefillEmail) => {
    if (prefillEmail) rEmail.value = prefillEmail;
    activate('register');
  };
  for (const [id, label] of [['otp', t('acct.tab.otp')], ['pwd', t('acct.tab.pwd')], ['register', t('acct.registerTab')]]) {
    nav.appendChild(el('button', { class: 'kt-tab', type: 'button', 'data-tab': id,
      onclick: () => (id === 'register' ? openRegisterPanel() : activate(id)) }, label));
    panels[id] = el('section', { class: 'kt-panel hidden' });
  }
  panels.reset = el('section', { class: 'kt-panel hidden' });
  panels.register = el('section', { class: 'kt-panel hidden' });
  nav.querySelector('[data-tab=otp]').classList.add('active');
  panels.otp.classList.remove('hidden');

  const tryCall = async (fn) => {
    msg.innerHTML = '';
    try {
      await fn();
    } catch (e) {
      if (isAccountPending(e)) { renderPendingAccount(document.getElementById('main')); throw e; }
      const code = (e && (e.mxCode || e.code)) || '';
      const msgText = (e && e.message) || String(e || '');
      const errBox = el('div', { class: 'kt-msg error' }, msgText);
      // N-113：INVALID_OTP 错误块内联「去注册」引导，预填已输入的邮箱并切到注册面板
      if (code === 'INVALID_OTP' || msgText.includes('INVALID_OTP')) {
        const emailGuess = oEmail.value.trim() || pEmail.value.trim() || rEmail.value.trim();
        errBox.appendChild(el('div', { style: 'margin-top:.5rem' },
          el('button', { type: 'button', class: 'kt-btn', 'data-action': 'go-register',
            onclick: () => openRegisterPanel(emailGuess) }, t('acct.goRegisterInstead'))));
      }
      msg.appendChild(errBox);
      // 限流补充提示（服务端 429 带 Retry-After，CONTRACT §2.3）
      if (e && e.retryAfter) msg.appendChild(el('div', { class: 'kt-hint' }, t('acct.retryAfter', e.retryAfter)));
      // 网络类错误（httpFetch kind=network）大概率是服务端地址未指向自托管实例：
      // 直接给出配置路径，打通"服务端完全无法使用"的断链（v4.18.5 用户反馈）
      if (e && e.kind === 'network') {
        msg.appendChild(el('div', { class: 'kt-hint', style: 'margin-top:.4rem' }, t('acct.uc.netErrHint')));
      }
      throw e;  // 供调用方按 mxCode 分支（如 EMAIL_NOT_VERIFIED 切验证码登录）
    }
  };

  // 设备数权益执行点（CONTRACT §11.2 执行点 2）：登录 403 DEVICE_LIMIT_EXCEEDED →
  // 就地口径说明 + 双按钮（R1-product P0-2 整改：原「前往服务端升级 / 管理设备」指向的
  // 服务端 Web 页既无订阅购买也无设备/会话管理，被拒用户被引到死胡同）：
  //   ①「在已登录设备退出」展开插件内吊销路径指引（含「找回密码」兜底——重置成功即吊销全部会话）；
  //   ②「升级权益」直接打开扩展内弹出式订阅页（复用 openSubscriptionDialog，无需跳服务端）。
  // 台数口径：优先错误体 used/limit 字段（服务端将来结构化下发）；现状从 message 的
  // (used/limit) 解析（全角/半角括号都兼容），拿不到则退化为无数值的通用口径。
  const paintDeviceLimit = (e) => {
    msg.innerHTML = '';
    const body = (e && e.body) || {};
    const m = /[（(](\d+)\s*\/\s*(\d+)[）)]/.exec((e && e.message) || '');
    const used = Number(body.used != null ? body.used : (m ? m[1] : NaN));
    const limit = Number(body.limit != null ? body.limit : (m ? m[2] : NaN));
    const box = el('div', { class: 'kt-msg error' },
      el('div', {}, Number.isFinite(limit)
        ? t('acct.err.deviceLimit', limit)
        : (e && e.message) || t('acct.err.deviceLimitNoLimit')));
    if (Number.isFinite(used) && Number.isFinite(limit)) {
      box.append(el('div', { class: 'kt-hint', style: 'margin-top:.3rem' }, t('acct.err.deviceLimitUsed', used, limit)));
    }
    // ① 展开式指引（默认折叠）：把「去哪里退出已登录设备」一步步指出来
    const guide = el('div', { class: 'kt-hint', style: 'display:none;margin:.7rem 0 0;text-align:left;line-height:1.7' },
      el('div', {}, '· ' + t('acct.err.deviceLimitGuide1')),
      el('div', {}, '· ' + t('acct.err.deviceLimitGuide2')));
    const btnRevoke = el('button', { class: 'kt-btn', type: 'button' }, t('acct.err.deviceLimitBtnRevoke'));
    btnRevoke.addEventListener('click', () => {
      guide.style.display = guide.style.display === 'none' ? '' : 'none';
    });
    // ② 升级权益：扩展内弹出式订阅页（/api/v2/plans 是公开端点，未登录也能拉方案对照）
    const btnUpgrade = el('button', { class: 'kt-btn primary', type: 'button' }, t('acct.err.deviceLimitBtnUpgrade'));
    btnUpgrade.addEventListener('click', async () => {
      let plans = null, channels = [];
      try {
        const p = unwrap(await sendMsg('subscription.plans')) || {};
        plans = p.plans || {}; channels = Array.isArray(p.paymentChannels) ? p.paymentChannels : [];
      } catch { /* 目录拉取失败：订阅页内置 free 兜底卡，照常可看权益对照 */ }
      openSubscriptionDialog({ sub: null, plans, channels, onPaid: () => {}, noSession: true });
    });
    box.append(el('div', { class: 'kt-row', style: 'margin-top:.7rem' }, btnRevoke, btnUpgrade), guide);
    msg.append(box);
  };

  // ---- 验证码登录 tab（纯登录；B40 禁隐式建号维持——老板澄清：仅手机号验证可自动建号，邮箱不允许）----
  // 未注册邮箱发码不投递、验码 400 INVALID_OTP（CONTRACT §3.16）；注册走「注册新账号」内嵌面板。
  let oSending = false;
  const oCdBtn = el('button', { class: 'kt-btn', type: 'button' }, t('acct.sendCode'));
  const oCd = bindCooldown(oCdBtn);
  oCdBtn.addEventListener('click', () => {
    if (oSending) return;
    oSending = true; oCdBtn.disabled = true;
    tryCall(async () => {
      const email = oEmail.value.trim();
      if (!email) throw new Error(t('acct.needEmail'));
      await unwrap(await sendMsg('auth.sendOtp', { email, type: 'sign-in' }));
      oCd.start();
      msg.appendChild(el('div', { class: 'kt-msg ok' }, t('acct.codeSent')));
    }).catch(() => {}).finally(() => {
      oSending = false;
      if (!oCd.active()) oCdBtn.disabled = false;
    });
  });
  panels.otp.append(
    field(t('acct.email'), oEmail),
    field(t('acct.otp'), el('div', { class: 'kt-row', style: 'gap:.5rem' }, oCode, oCdBtn)),
    agreeRows[0],
    el('button', { class: 'kt-btn primary mx-btn-block', onclick: function () { busy(this, () => tryCall(async () => {
      if (!agreeGuard()) return;
      const email = oEmail.value.trim();
      if (!email) throw new Error(t('acct.needEmail'));
      if (!oCode.value.trim()) throw new Error(t('acct.otpNeedFirst'));
      unwrap(await sendMsg('auth.signInOtp', { email, code: oCode.value.trim() }));
      toast(t('acct.loginOk'), 'ok'); main().then(() => {});
    })).catch(() => {}); } }, t('acct.login')),
    el('div', { class: 'mx-auth-hint' }, t('acct.noAccountPre'),
      el('a', { href: '#', onclick: (e) => { e.preventDefault(); openRegisterPanel(); } }, t('acct.registerLink'))));

  // ---- 账号密码登录 tab（忘记密码在密码框正下方 → 内嵌两步找回；对无密码账号，找回=设置密码）----
  panels.pwd.append(
    field(t('acct.email'), pEmail),
    field(t('acct.pwd'), pPwd),
    el('div', { class: 'mx-forgot' }, el('a', { href: '#', onclick: (e) => {
      e.preventDefault();
      sEmail.value = pEmail.value;
      activate('reset');
    } }, t('acct.forgot'))),
    agreeRows[1],
    el('button', { class: 'kt-btn primary mx-btn-block', onclick: function () { busy(this, () => tryCall(async () => {
      if (!agreeGuard()) return;
      unwrap(await sendMsg('auth.login', { email: pEmail.value, password: pPwd.value }));
      toast(t('acct.loginOk'), 'ok'); main().then(() => {});
    })).catch((e) => {
      // EMAIL_NOT_VERIFIED（存量未验证账号走密码登录）：切验证码登录预填邮箱——
      // OTP 验证成功即翻转 email_verified（持码即邮箱所有权证明），与注册验证同一信任模型
      if (e && e.mxCode === 'EMAIL_NOT_VERIFIED') {
        activate('otp');
        oEmail.value = pEmail.value;
        msg.appendChild(el('div', { class: 'kt-msg error' }, (e && e.message) || t('acct.emailNotVerified')));
        msg.appendChild(el('div', { class: 'kt-hint', style: 'margin-top:.4rem' }, t('acct.otpVerifyHint')));
      } else if (e && e.mxCode === 'DEVICE_LIMIT_EXCEEDED') {
        paintDeviceLimit(e);
      }
    }); } }, t('acct.login')));

  // ---- 找回（两步：发码 → 验证码 + 新密码；重置成功即吊销全部会话） ----
  let sSending = false;
  const sCdBtn = el('button', { class: 'kt-btn', type: 'button' }, t('acct.sendCode'));
  const sCd = bindCooldown(sCdBtn);
  sCdBtn.addEventListener('click', () => {
    if (sSending) return;
    sSending = true; sCdBtn.disabled = true;
    tryCall(async () => {
      const email = sEmail.value.trim();
      if (!email) throw new Error(t('acct.needEmail'));
      await unwrap(await sendMsg('auth.requestReset', { email }));
      sCd.start();
      msg.appendChild(el('div', { class: 'kt-msg ok' }, t('acct.codeSent')));
    }).catch(() => {}).finally(() => {
      sSending = false;
      if (!sCd.active()) sCdBtn.disabled = false;   // 冷却已启动则交给倒计时恢复
    });
  });
  panels.reset.append(
    field(t('acct.email'), el('div', { class: 'kt-row', style: 'gap:.5rem' }, sEmail, sCdBtn)),
    field(t('acct.otp'), sCode),
    field(t('acct.newPwd'), sPwd), sHint,
    el('button', { class: 'kt-btn primary mx-btn-block', onclick: function () { busy(this, () => tryCall(async () => {
      unwrap(await sendMsg('auth.reset', {
        email: sEmail.value.trim(), otp: sCode.value.trim(), newPassword: sPwd.value }));
      msg.appendChild(el('div', { class: 'kt-msg ok' }, t('acct.pwdResetOk')));
      activate('pwd');   // 重置成功回到密码登录（旧会话已全部吊销，须用新密码重登；对无密码账号本流程=设置密码）
      pEmail.value = sEmail.value;
      pPwd.value = '';
    })).catch(() => {}); } }, t('acct.reset')),
    el('div', { class: 'mx-auth-hint' }, el('a', { href: '#', onclick: (e) => { e.preventDefault(); activate('pwd'); } }, t('acct.resetBack'))));

  // ---- 注册（内嵌流程，B40 口径：显式注册=建号唯一路径）----
  // 注册即验证：建号（sign-up，服务端自动发码；重复邮箱 200 不泄露存在性）→ 输入验证码 → verify 即登录。
  // 首次之后只走 sendOtp 重发（sign-up 有 5 次/小时限流，CONTRACT §2.3）。
  // 未填验证码点「注册」= 先建号+发码（沿用原注册面板语义）。
  let rSignedUp = false, rSending = false, rSignedUpFor = '';
  const rCdBtn = el('button', { class: 'kt-btn', type: 'button' }, t('acct.sendCode'));
  const rCd = bindCooldown(rCdBtn);
  const registerCodeCore = async () => {
    const email = rEmail.value.trim();
    if (!email) throw new Error(t('acct.needEmail'));
    if (!rPwd.value || !rPwd2.value) throw new Error(t('acct.pwdNeedFirst'));
    if (rPwd.value !== rPwd2.value) throw new Error(t('acct.pwdMismatch'));
    if (!rSignedUp || rSignedUpFor !== email.toLowerCase()) {
      unwrap(await sendMsg('auth.signup', { email, password: rPwd.value }));
      rSignedUp = true;
      rSignedUpFor = email.toLowerCase();
    }
    await unwrap(await sendMsg('auth.sendOtp', { email }));
    rCd.start();
    msg.appendChild(el('div', { class: 'kt-msg ok' }, t('acct.codeSent')));
  };
  // §3.17 域名管控：注册被拒 403 DOMAIN_NOT_ALLOWED 由 tryCall 直显双语 message；补就地
  // 视觉锚点——邮箱框红框 + 聚焦（明确「哪个字段触发拒绝」），再次输入即清除。
  const markSignupDenied = (e) => {
    if (!e || e.mxCode !== 'DOMAIN_NOT_ALLOWED') return;
    rEmail.classList.add('kt-invalid');
    rEmail.focus();
  };
  rEmail.addEventListener('input', () => rEmail.classList.remove('kt-invalid'));
  rCdBtn.addEventListener('click', () => {
    if (rSending) return;   // 请求进行中防重复点击（倒计时启动前按钮仍可点）
    rSending = true; rCdBtn.disabled = true;
    tryCall(registerCodeCore).catch(markSignupDenied).finally(() => {
      rSending = false;
      if (!rCd.active()) rCdBtn.disabled = false;   // 冷却已启动则交给倒计时恢复
    });
  });
  panels.register.append(
    field(t('acct.email'), rEmail),
    field(t('acct.otp'), el('div', { class: 'kt-row', style: 'gap:.5rem' }, rCode, rCdBtn)),
    field(t('acct.pwd'), rPwd),
    el('div', { class: 'kt-hint', style: 'min-height:1.2rem' }, t('acct.pwdPolicy')), rHint,
    field(t('acct.pwdConfirm'), rPwd2),
    agreeRows[2],
    el('button', { class: 'kt-btn primary mx-btn-block', onclick: function () { busy(this, () => tryCall(async () => {
      if (!agreeGuard()) return;
      const email = rEmail.value.trim();
      const otp = rCode.value.trim();
      if (!otp) { await registerCodeCore(); return; }   // 未填验证码：先走建号+发码
      unwrap(await sendMsg('auth.verifyEmail', { email, otp }));
      // P1-3 口径声明：邮箱验证成功即建立会话并占用 1 个设备额度——欢迎语直接亮出
      // 「本设备已占用 1/N 台」（N 取自 /me/usage entitlements；取不到则退回原欢迎语）
      let quotaMsg = t('acct.registerOk');
      try {
        const u = unwrap(await sendMsg('subscription.get'));
        const n = u && u.entitlements && u.entitlements.devices;
        if (n != null) quotaMsg = t('acct.registerOkQuota', n);
      } catch { /* 用量拉取失败不阻塞注册旅程 */ }
      toast(quotaMsg, 'ok'); main().then(() => {});
    })).catch(markSignupDenied); } }, t('acct.register')),
    el('div', { class: 'mx-auth-hint' }, el('a', { href: '#', onclick: (e) => { e.preventDefault(); activate('otp'); } }, t('acct.resetBack'))));

  // 底部「说明」卡（UI1，2026-11-13 用户需求）：服务侧开关 + 文案可自定义——
  // /api/v2/plans 公开端点附带 ui.loginNote（enabled/text/textEn，服务端管理台可配）。
  // 先以内置文案挂载（不阻塞渲染），再异步按服务端配置校正：
  // enabled=false → 整卡隐藏；文案为空/请求失败/旧服务端 → 保持内置文案（行为同旧版）。
  const aboutCard = el('div', { class: 'kt-card', style: 'max-width:40rem;margin:1rem auto 0' },
    el('h3', {}, t('acct.about')),
    el('p', { class: 'kt-hint mx-login-note' }, t('acct.aboutCloud')));
  mainEl.append(
    el('div', { class: 'kt-card mx-auth', style: 'max-width:40rem;margin:0 auto' },
      el('h2', { class: 'mx-auth-title' }, t('acct.welcome')), nav, ...Object.values(panels), msg),
    aboutCard);
  try {
    const res = await httpFetch(String(settings.accountServer || '').replace(/\/$/, '') + '/api/v2/plans', { timeoutMs: 8000 });
    const note = res.ok && res.json && res.json.ui && res.json.ui.loginNote;
    if (note && note.enabled === false) {
      aboutCard.remove();   // 服务端开关关闭：整卡隐藏（节点已挂载，remove 生效）
    } else if (note) {
      const text = getLang() === 'en' ? (note.textEn || note.text) : (note.text || note.textEn);
      if (text) aboutCard.querySelector('.mx-login-note').textContent = text;
    }
  } catch { /* 服务端不可达/未配置：保留内置文案 */ }
}

// ---------------- 支付对话框（需求 §3.3 / UI 规范 §3；订单契约对齐 /api/v2/orders + §12 双驱动） ----------------
// 下单 → 收银台 → 3s 轮询订单状态 → 支付成功刷新权益。
// 双流适配（CONTRACT §12.2）：
//   payKind=cashier  → 沙箱收银台对话框（二维码占位 / 倒计时 / sandboxToken，语义不变）；
//   payKind=external → 提示「正在打开支付页」+ chrome.tabs.create 打开 Hyperswitch 托管收银页
//                      + 订单轮询弹层（可复制链接兜底）→ 轮询 paid → 关弹层刷权益。
// 订单查询走页面直连 httpFetch（与设置页云端版本列表同先例：高频轮询不占 SW 消息总线，
// 令牌经 auth.session 取回已解密值，仅存于局部变量）
// 服务端返回 403 BETA_LOCKED 的套餐在本次页面会话内临时锁定购买按钮（直到刷新页面重新评估服务端门控）
const betaLockedPlans = new Set();

async function openPayDialog({ planKey, period, channel, onPaid, clientRequestId = newClientRequestId(), onBetaLocked = null }) {
  let order = null;
  try {
    // A-107：一次结算弹窗意图共用一个稳定 clientRequestId（sendMsg 内部尝试亦共用），供服务端幂等去重
    const r = unwrap(await sendMsg('subscription.order', { plan: planKey, period, channel, clientRequestId })) || {};
    order = r.order || r;   // 兼容扁平结构（服务端直接回订单对象）
  } catch (e) {
    if (isAccountPending(e)) { renderPendingAccount(document.getElementById('main')); return; }
    // BETA_LOCKED：服务端 BETA 门控锁单（非客户端 MOOX_BETA 显示标志）——记录套餐锁并临时禁用对应购买按钮
    if (e && e.mxCode === 'BETA_LOCKED') {
      betaLockedPlans.add(planKey);
      if (onBetaLocked) { try { onBetaLocked(planKey); } catch { /* 忽略 */ } }
      toast(t('pay.betaLocked'), 'error');
      return false;
    }
    if (e && (e.mxCode === 'MSG_TIMEOUT' || e.code === 'MSG_TIMEOUT')) {
      toast(t('common.opFailed', getLang() === 'en'
        ? 'Request timed out — verifying whether the order was created; do not resubmit immediately'
        : '请求超时，正在核对处理结果…请确认是否已建单后再决定是否重试'), 'error', { duration: 6000 });
      return;
    }
    toast(t('common.opFailed', e.message), 'error'); return;
  }
  if (!order || !(order.id || order.payUrl)) { toast(t('pay.createFail'), 'error'); return false; }
  // payKind 判定：新契约以响应 payKind 为准；旧服务端无该字段时按响应形状推导
  //（沙箱响应带 sandboxToken/qrContent → cashier，仅 payUrl → external）
  const payKind = order.payKind || ((order.sandboxToken || order.qrContent) ? 'cashier' : 'external');

  const overlay = el('div', { class: 'pay-overlay' });
  const modal = el('div', { class: 'pay-modal' });
  const closeBtn = el('button', { class: 'kt-btn', type: 'button', title: t('common.close') }, '×');
  const statusLabel = el('span', {}, payKind === 'external' ? t('pay.opening') : t('pay.waiting'));
  const statusEl = el('div', { class: 'pay-status' }, statusLabel);
  const opsEl = el('div', { class: 'kt-row', style: 'justify-content:center;flex-wrap:wrap' });
  let pollTimer = 0, cdTimer = 0, querying = false, paySettled = false;
  const stopTimers = () => { clearInterval(pollTimer); clearInterval(cdTimer); };
  const close = () => { stopTimers(); overlay.remove(); };
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const chName = t('pay.channel.' + (order.channel || channel || 'wechat'));
  const copyBtnFor = (text) => el('button', { class: 'kt-btn', type: 'button', onclick: () => {
    navigator.clipboard.writeText(text).then(() => toast(t('pay.copied'), 'ok'), () => {});
  } }, t('pay.copyLink'));

  const succeed = () => {
    stopTimers();
    statusEl.innerHTML = '';
    statusEl.append(el('span', { style: 'color:var(--ok);font-weight:700' }, '✓ ' + t('pay.success')));
    opsEl.innerHTML = '';
    const done = el('button', { class: 'kt-btn primary' }, t('pay.done'));
    done.addEventListener('click', close);
    opsEl.append(done);
    toast(t('pay.success'), 'ok');
    onPaid && onPaid();
  };
  const failOrder = () => {
    stopTimers();
    statusEl.innerHTML = '';
    statusEl.append(el('span', { style: 'color:var(--danger);font-weight:700' }, '✗ ' + t('pay.expired')));
    opsEl.innerHTML = '';
    const retry = el('button', { class: 'kt-btn primary' }, t('pay.retry'));
    retry.addEventListener('click', () => { close(); openPayDialog({ planKey, period, channel, onPaid }); });
    opsEl.append(retry);
  };

  // 订单状态轮询（有订单 id 才可查；GET /api/v2/orders/:id，02 §4.2 同 v1 语义——
  // cashier/external 两驱动共用同一状态机：paid → 刷新权益；expired/closed → 重下）
  const queryOnce = async () => {
    if (!order.id || querying || paySettled) return;
    querying = true;
    try {
      const session = unwrap(await sendMsg('auth.session'));
      const { accountServer } = await getSettings();
      const base = String(accountServer || '').replace(/\/$/, '');
      const res = await httpFetch(base + '/api/v2/orders/' + encodeURIComponent(order.id),
        { headers: { Authorization: 'Bearer ' + session.token }, timeoutMs: 15000 });
      if (!res.ok) return;
      const j = res.json || {};
      const o = j.order || j;   // 兼容扁平结构
      if (o.status === 'paid') { paySettled = true; succeed(); }
      else if (o.status === 'expired' || o.status === 'closed') failOrder();
    } catch { /* 轮询失败静默，下次再试 */ } finally { querying = false; }
  };
  if (order.id) {
    pollTimer = setInterval(queryOnce, 3000);
    if (order.expiresAt) {
      const cd = el('span', { class: 'kt-hint' });
      const paintCd = () => {
        const left = Math.max(0, order.expiresAt - Date.now());
        cd.textContent = `${String(Math.floor(left / 60000)).padStart(2, '0')}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`;
        // R1-code P2-13：倒计时归零只停倒计时本身，订单轮询保留至 paid/expired——
        // 网关侧刚支付/时钟偏差时，旧实现会连带停轮询，弹层停在「等待支付完成」只剩手动查询
        if (left <= 0) { clearInterval(cdTimer); queryOnce().catch(() => {}); }
      };
      cdTimer = setInterval(paintCd, 1000);
      paintCd();
      statusEl.append(' · ', cd);
    }
  }

  modal.append(
    el('div', { class: 'pay-head' }, el('b', {}, `${t('pay.title')} · ${chName}`), closeBtn),
    el('div', { class: 'pay-amount' }, order.amount != null ? `￥${order.amount}` : ''),
    statusEl, opsEl);

  if (payKind === 'external') {
    // Hyperswitch 托管收银页（§12.2）：下单成功即开新标签；弹层只负责「等待 + 轮询 + 兜底」。
    // 打开动作复用（标签被误关可再点）；协议白名单校验同沙箱流（安全审查 P2-4）。
    const openExternal = () => {
      const u = order.payUrl || '';
      if (u && /^https?:/i.test(u)) chrome.tabs.create({ url: u });
      else toast(t('pay.badUrl'), 'error');
    };
    const reopen = el('button', { class: 'kt-btn primary', type: 'button' }, t('pay.openExternal'));
    reopen.addEventListener('click', openExternal);
    opsEl.innerHTML = '';
    opsEl.append(reopen, copyBtnFor(order.payUrl || ''),
      (() => { const b = el('button', { class: 'kt-btn', type: 'button' }, t('pay.check')); b.addEventListener('click', queryOnce); return b; })());
    modal.append(el('p', { class: 'kt-hint', style: 'text-align:left' }, t('pay.externalHint')));
    openExternal();
    statusLabel.textContent = t('pay.waiting');   // 打开后进入「等待支付完成」轮询语义
  } else {
    // 沙箱收银台（现状语义保留）：二维码占位 + 打开收银台 + 复制链接 + 我已完成支付
    const qrBox = el('div', { class: 'pay-qr' },
      el('div', { class: 'pay-qrbox' }, t('pay.qrSandbox')),
      el('div', { class: 'kt-hint', style: 'word-break:break-all;user-select:all' }, order.qrContent || order.payUrl || ''));
    const openCashier = el('button', { class: 'kt-btn primary', type: 'button' }, t('pay.openCashier'));
    openCashier.addEventListener('click', () => {
      const u = order.payUrl || order.qrContent;
      if (u && /^https?:/i.test(u)) chrome.tabs.create({ url: u });
      else toast(t('pay.badUrl'), 'error');
    });
    const checkBtn = el('button', { class: 'kt-btn', type: 'button' }, t('pay.check'));
    checkBtn.addEventListener('click', queryOnce);
    opsEl.append(openCashier, order.qrContent ? copyBtnFor(order.qrContent) : null, checkBtn);
    modal.append(qrBox);
    // 沙箱支付令牌（02 §5.2）：SandboxGateway 下发的一次性 sandboxToken，供沙箱收银台
    // 「模拟支付成功」校验（一次性、过期即失效）；external 驱动无票据概念不渲染
    if (order.sandboxToken) {
      modal.append(el('div', { class: 'kt-row', style: 'justify-content:center;flex-wrap:wrap;align-items:center;margin-top:.6rem' },
        el('span', { class: 'kt-hint', style: 'user-select:all;word-break:break-all' }, t('pay.sandboxToken') + order.sandboxToken),
        copyBtnFor(order.sandboxToken)));
    }
  }
  overlay.append(modal);
  document.body.appendChild(overlay);
  return true;
}

// ---------------- 弹出式订阅页（B39 订阅管理「去升级」）：mx-dialog 大模态 ----------------
// 方案卡双列（free/pro 权益五项清单对照）+ 月/年价切换 + 渠道选择（paymentChannels）→ 确认下单。
// 下单交给 openPayDialog（双流适配）；渠道为空时只读展示（pay.disabled）。
// noSession（R1-product P0-2）：登录受设备数限制的场景下本机无会话——不标「当前」方案、
// 确认下单改为提示先登录（下单端点需要会话，不能把用户再推进死胡同）。
function openSubscriptionDialog({ sub, plans, channels, onPaid, noSession }) {
  const cat = (plans && Object.keys(plans).length) ? plans
    : { free: { name: 'Free', price: { month: 0, year: 0 }, entitlements: (sub && sub.entitlements) || {} } };
  const chs = Array.isArray(channels) ? channels.slice() : [];
  const canBuy = chs.length > 0;
  const curPlan = (sub && sub.plan) || 'free';
  const curActive = !sub || sub.status !== 'expired';
  let period = 'month';
  let selected = (curPlan !== 'free' && cat[curPlan]) ? curPlan : (cat.pro ? 'pro' : Object.keys(cat).find((k) => k !== 'free') || 'free');
  let channel = chs[0] || '';

  const overlay = el('div', { class: 'pay-overlay' });
  const modal = el('div', { class: 'pay-modal uc-submodal' });
  const closeBtn = el('button', { class: 'kt-btn', type: 'button', title: t('common.close') }, '×');
  const close = () => overlay.remove();
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const priceLabel = (conf, p) => {
    const v = conf && conf.price && conf.price[p];
    return v ? `¥${v} / ${p === 'month' ? t('acct.sub.monthly') : t('acct.sub.yearly')}` : t('acct.sub.freePrice');
  };

  const planWrap = el('div', { class: 'uc-plans' });
  const periodSeg = el('div', { class: 'mx-seg', style: 'margin:.2rem 0 .8rem' });
  const footEl = el('div', {});

  const paintPeriod = () => {
    periodSeg.innerHTML = '';
    for (const p of ['month', 'year']) {
      const b = el('button', { type: 'button', class: p === period ? 'on' : '' },
        t(p === 'month' ? 'acct.sub.monthly' : 'acct.sub.yearly'));
      b.addEventListener('click', () => { period = p; paintPeriod(); paintPlans(); paintFoot(); });
      periodSeg.append(b);
    }
  };
  const paintPlans = () => {
    planWrap.innerHTML = '';
    for (const [key, conf] of Object.entries(cat)) {
      const isCur = !noSession && key === curPlan && curActive;
      const card = el('div', { class: 'uc-plan' + (key === selected ? ' picked' : '') + (isCur ? ' current' : ''), role: 'button', tabindex: '0' });
      card.append(
        el('div', { style: 'display:flex;align-items:center;gap:.6rem;flex-wrap:wrap' },
          el('b', { style: 'font-size:1.6rem' }, conf.name || key),
          isCur ? el('span', { class: 'uc-badge plan' }, t('acct.plan.current')) : null,
          (MOOX_BETA && key !== 'free') ? el('span', { class: 'uc-badge', 'data-beta-badge': '1', style: 'color:var(--warn);border-color:var(--warn)' }, t('acct.sub.sandboxBadge')) : null),
        el('div', { class: 'kt-hint', style: 'margin:.2rem 0 .4rem' }, priceLabel(conf, period)),
        entListBox(conf.entitlements));
      card.addEventListener('click', () => { selected = key; paintPlans(); paintFoot(); });
      planWrap.append(card);
    }
  };
  const paintFoot = () => {
    footEl.innerHTML = '';
    const conf = cat[selected] || {};
    if (!canBuy) { footEl.append(el('p', { class: 'kt-hint' }, t('pay.disabled'))); return; }
    // 渠道选择（paymentChannels：微信 / 支付宝，§9.1）+ 确认下单（交 openPayDialog 双流适配）
    const chRow = el('div', { class: 'kt-row', style: 'align-items:center' },
      el('span', { class: 'kt-hint' }, t('acct.sub.channel')));
    for (const ch of chs) {
      const b = el('button', { class: 'kt-btn pay-ch pay-ch-' + ch + (ch === channel ? ' picked' : ''), type: 'button' }, t('pay.channel.' + ch));
      b.addEventListener('click', () => { channel = ch; paintFoot(); });
      chRow.append(b);
    }
    const price = conf.price && conf.price[period];
    const lockedByBeta = betaLockedPlans.has(selected);
    const confirmBtn = el('button', { class: 'kt-btn primary', type: 'button', 'data-sub-buy': selected },
      lockedByBeta ? t('pay.betaLockedBtn')
        : (selected !== 'free' && price) ? `${t('acct.sub.confirmOrder')} · ¥${price}` : t('acct.sub.confirmOrder'));
    if (selected === 'free') { confirmBtn.disabled = true; confirmBtn.title = t('acct.sub.freePrice'); }
    if (lockedByBeta) { confirmBtn.disabled = true; confirmBtn.title = t('pay.betaLockedBtn'); }
    confirmBtn.addEventListener('click', async () => {
      if (selected === 'free' || lockedByBeta || confirmBtn.disabled) return;
      // 未登录（设备数受限登录场景）：下单端点需要会话，明确提示先登录，不制造假下单
      if (noSession) { toast(t('pay.needLogin'), 'error'); return; }
      confirmBtn.disabled = true;
      const ok = await openPayDialog({ planKey: selected, period, channel, onPaid });
      if (ok) close();
      else { paintFoot(); }   // 含 BETA_LOCKED：重新渲染 footer 使对应购买按钮禁用并显示锁定文案
    });
    footEl.append(chRow, el('div', { class: 'kt-row', style: 'margin-top:.8rem' }, confirmBtn));
    if (lockedByBeta) footEl.append(el('p', { class: 'kt-hint', 'data-beta-locked': selected }, t('pay.betaLockedBtn')));
  };
  paintPeriod();
  paintPlans();
  paintFoot();

  modal.append(
    el('div', { class: 'pay-head' }, el('b', {}, t('acct.sub.pickPlan')), closeBtn),
    periodSeg, planWrap, footEl);
  if (MOOX_BETA) modal.append(el('p', { class: 'kt-hint', 'data-sandbox-note': '1', style: 'text-align:left;margin-top:.8rem;color:var(--warn);font-weight:600' }, t('acct.sub.sandboxNote')));
  overlay.append(modal);
  document.body.appendChild(overlay);
}

// ---------------- N-102：JSON 备份导出与登出/注销后本地数据清理 ----------------
async function downloadJsonBackup() {
  const snap = unwrap(await sendMsg('sync.export'));
  const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'moox-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } }, 10000);
}

// 硬顺序前提：调用本函数前必须先完成 auth.logout / auth.deleteAccount（服务端 sign-out/会话吊销 + 本地 kt_session 已删、epoch 已递增），
// 确保云同步与 SSE 已无法再用旧会话上传。本函数只清本地记录与墓碑存储，绝不写删除墓碑、绝不调用 sync.push/scheduleAutoSync。
async function clearLocalDataAfterSignout() {
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(KEPTAB_STORE, 'readwrite');
        tx.objectStore(KEPTAB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch { resolve(); }
    });
  } catch { /* 忽略 */ }
  await new Promise((resolve) => {
    try {
      const req = indexedDB.open('moox-trash', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: '_id' });
      };
      req.onsuccess = () => {
        const d = req.result;
        try {
          if (!d.objectStoreNames.contains('items')) { d.close(); resolve(); return; }
          const tx = d.transaction('items', 'readwrite');
          tx.objectStore('items').clear();
          tx.oncomplete = () => { d.close(); resolve(); };
          tx.onerror = () => { try { d.close(); } catch { /* 忽略 */ } resolve(); };
          tx.onabort = tx.onerror;
        } catch { try { d.close(); } catch { /* 忽略 */ } resolve(); }
      };
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch { resolve(); }
  });
  try { await rlContentClear(); } catch { /* 阅读全文缓存清理失败不阻断登出 */ }
  // 直接 storageSet 覆盖空集合并清空墓碑/游标/归属，绝不写 mxListTombstones 删除标记
  await storageSet({
    readlater: [], readlaterUpdatedAt: Date.now(),
    mxListTombstones: {}, mxRlTombstones: {}, mxAccountSyncCursors: {},
    mxLocalDataOwner: null, mxAccountSyncNotice: null,
  });
  try { await saveSettings({ lastSyncVersion: 0, lastSyncTime: 0, lastSyncChannel: '' }); } catch { /* 忽略 */ }
}

// 登出/注销共用确认弹层：向后兼容的 confirmDialog extra 节点内嵌 [data-clear-local] checkbox 与「导出 JSON 备份」快捷按钮。
// 返回 null 表示取消；否则返回 { clearLocal: boolean }。
async function promptSessionExitConfirm({ title, message, okText, danger }) {
  const clearChk = el('input', { type: 'checkbox', 'data-clear-local': '1' });
  const exportBtn = el('button', { type: 'button', class: 'kt-btn', 'data-export-backup': '1' }, t('acct.exportBackupFirst'));
  exportBtn.addEventListener('click', async () => {
    if (exportBtn.disabled) return;
    exportBtn.disabled = true;
    try { await downloadJsonBackup(); toast(t('common.saved'), 'ok'); }
    catch (e) { toast(t('common.fail', (e && e.message) || e), 'error'); }
    finally { exportBtn.disabled = false; }
  });
  const extra = el('div', { style: 'display:flex;flex-direction:column;align-items:flex-start;gap:.6rem;margin-top:.4rem' },
    el('label', { style: 'display:flex;align-items:flex-start;gap:.45rem;font-weight:400;cursor:pointer' },
      clearChk, el('span', {}, t('acct.clearLocalDataChk'))),
    exportBtn);
  const ok = await confirmDialog(message, { title, okText, cancelText: t('common.cancel'), danger, extra });
  return ok ? { clearLocal: clearChk.checked } : null;
}

// 归属冲突弹窗：手动同步返回 LOCAL_OWNER_MISMATCH 时提示先导出备份；用户确认「备份并从云端重置」后
// 先自动下载本机 JSON 备份（导出失败则不重置，避免静默丢 A 未同步数据），再执行 replaceLocal 云端替换。
async function promptOwnerConflictResolution(prevOwner) {
  const exportBtn = el('button', { type: 'button', class: 'kt-btn', 'data-export-backup': '1' }, t('acct.exportBackupFirst'));
  exportBtn.addEventListener('click', () => {
    downloadJsonBackup().then(() => toast(t('common.saved'), 'ok'))
      .catch((e) => toast(t('common.fail', (e && e.message) || e), 'error'));
  });
  const ok = await confirmDialog(t('acct.ownerConflictMsg'), {
    title: t('acct.ownerConflictTitle'), okText: t('acct.ownerResetBtn'), cancelText: t('common.cancel'),
    extra: el('div', { style: 'display:flex;flex-direction:column;gap:.5rem;align-items:flex-start;margin-top:.4rem' },
      prevOwner ? el('p', { class: 'kt-hint', style: 'margin:0' }, 'uid: ' + prevOwner) : null, exportBtn),
  });
  if (!ok) return false;
  await downloadJsonBackup();   // 导出失败抛错 → catch 提示且不覆盖本机
  const r = unwrap(await sendMsg('sync.account.pull', { replaceLocal: true }));
  if (r && (r.aborted || r.code === 'LOCAL_OWNER_MISMATCH')) throw new Error(r.code || 'SYNC_ABORTED');
  return true;
}

// ---------------- 已登录：用户中心 ----------------
async function renderCenter(mainEl, session) {
  mainEl.innerHTML = '';
  const settings = await getSettings();
  const stored = await storageGet({ readlater: [] });
  const readlater = stored.readlater || [];
  let listCount = 0;
  try {
    const db = await openDb();
    listCount = await new Promise((resolve) => {
      const tx = db.transaction(KEPTAB_STORE, 'readonly');
      const req = tx.objectStore(KEPTAB_STORE).count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(-1);
      // 注意：连接由 common.js 模块级复用，这里不能 close
    });
  } catch { listCount = -1; }

  // ---- Profile 卡（v5 仅云端账号一种登录态，不再区分本机/远程徽标） ----
  const avatar = el('span', { class: 'uc-avatar' }, (session.email || '?').trim().charAt(0).toUpperCase());
  const planBadge = el('span', { class: 'uc-badge plan', style: 'display:none' });
  const profile = el('div', { class: 'kt-card uc-profile' },
    avatar,
    el('div', { style: 'min-width:0' },
      el('div', { style: 'font-size:1.7rem;font-weight:600;overflow-wrap:anywhere' }, session.email),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-top:.4rem' },
        el('span', { class: 'uc-badge' }, t('nav.cloudAccount')),
        planBadge,
        el('span', { class: 'kt-hint' }, t('acct.uc.loginAt', fmtTime(session.loginAt))))));
  // 套餐徽标与总览看板由 refreshSub()（订阅分区构建处）统一驱动，此处不再重复拉取

  // 总览看板容器（四张权益卡 + 方案徽标行）与订阅管理分区容器：由 refreshSub() 统一重绘
  const dash = el('div', { id: 'uc-dash' });
  let showSecFn = null;   // 侧栏分区切换桥接：看板「升级」按钮跳转到订阅分区

  // 同步权益状态行（数据与同步区）：订阅不含云同步时显示「去升级」；状态行语义，
  // 不弹错误 toast 轰炸（CONTRACT §11.2 执行点 3）
  const syncPlanLine = el('p', { class: 'kt-hint', id: 'acct-syncplan', style: 'display:none' });
  const paintSyncPlan = (blocked) => {
    syncPlanLine.style.display = blocked ? '' : 'none';
    syncPlanLine.innerHTML = '';
    if (!blocked) return;
    const up = el('a', { href: '#', onclick: (e) => { e.preventDefault(); if (showSecFn) showSecFn('billing'); } }, t('acct.dash.goUpgrade'));
    syncPlanLine.append(t('acct.sync.planBlocked') + ' ', up);
  };

  const stat = (label, value) => el('div', { class: 'kt-card', style: 'flex:1;min-width:14rem;text-align:center;margin:.6rem' },
    el('div', { style: 'font-size:3rem;font-weight:700;color:var(--accent)' }, String(value)),
    el('div', { class: 'text-muted' }, label));

  const syncBtn = (label, type) => {
    const b = el('button', { class: 'kt-btn', type: 'button', 'data-sync-type': type, onclick: async () => {
      b.disabled = true; b.textContent = t('common.syncing');
      try {
        const r = unwrap(await sendMsg(type));
        const mismatch = r && (r.code === 'LOCAL_OWNER_MISMATCH' || (r.pulled && r.pulled.code === 'LOCAL_OWNER_MISMATCH'));
        if (mismatch) {
          if (await promptOwnerConflictResolution(r.prevOwner || (r.pulled && r.pulled.prevOwner))) {
            toast(t('acct.ownerResetDone'), 'ok');
            await main();
            return;
          }
        } else if (r && (r.code === 'LOCAL_OWNER_UNBOUND' || (r.pulled && r.pulled.code === 'LOCAL_OWNER_UNBOUND'))) {
          toast(t('acct.ownerConflictMsg'), 'info', { duration: 5000 });
        } else if (r && (r.aborted || (r.pushed && r.pushed.aborted))) {
          toast(t('common.syncDone'), 'info');
        } else {
          toast(t('common.syncDone'), 'ok');
        }
      } catch (e) {
        // 权益门控：SYNC_NOT_IN_PLAN → 状态行（去升级），不弹错误 toast；其余照常报错
        if (e && e.mxCode === 'SYNC_NOT_IN_PLAN') paintSyncPlan(true);
        else toast(t('common.fail', e.message), 'error');
      }
      b.disabled = false; b.textContent = label;
    } }, label);
    return b;
  };

  // ---- 分区：总览（数据看板：四张权益卡 + 方案徽标行 + 本地统计与快捷操作） ----
  const overview = el('div', { class: 'uc-sec on', id: 'uc-overview' },
    dash,
    el('div', { style: 'display:flex;flex-wrap:wrap;margin:0 -.6rem' },
      stat(t('acct.stat.lists'), listCount < 0 ? '—' : listCount),
      stat(t('acct.stat.rl'), readlater.length),
      stat(t('acct.stat.unread'), readlater.filter((x) => !x.readAt).length),
      stat(t('acct.stat.ai'), readlater.filter((x) => x.aiSummary).length)),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.uc.quick')),
      el('div', { class: 'kt-row', style: 'flex-wrap:wrap' },
        el('a', { class: 'kt-btn', href: '#/readlater' }, t('acct.openRl')),
        syncBtn(t('acct.uc.syncNow'), 'sync.account'),
        el('a', { class: 'kt-btn', href: '#/options?tab=data' }, t('acct.syncSettings')))));

  // ---- 分区：账号安全（改密 + 设备与会话；字段对齐 better-auth 会话契约） ----
  // 设备额度口径行（P1-3）：头部声明「已用 X / N 台」——服务端按活跃会话行计设备数，
  // 列表长度即已占台数；N 取共享 usage 的 entitlements.devices，取不到则整行隐藏。
  const sessQuota = el('p', { class: 'kt-hint', style: 'display:none' });
  const oldPwd = el('input', { type: 'password' });
  const newPwd = el('input', { type: 'password', placeholder: t('acct.pwdPolicy') });
  const cpMsg = el('div', {});
  const sessBox = el('div', {});
  // 单飞共享 /me/usage（R1-code P2-2 前端多拉面收敛）：本渲染周期内 看板 refreshSub /
  // 用量明细 refreshUsage / 设备额度口径行 共用一次 subscription.get；
  // 支付成功或手动刷新传 bust=true 强制重拉，避免权益刷新后仍吃旧缓存。
  let usageInflight = null;
  const usageFetch = (bust) => {
    if (bust || !usageInflight) {
      const p = sendMsg('subscription.get', undefined, { timeout: 10000 }).then((r) => unwrap(r));
      usageInflight = p;
      // 失败不缓存；只在「当前就是这一个」时清空，避免旧请求的失败把新请求顶掉
      p.catch(() => { if (usageInflight === p) usageInflight = null; });
    }
    return usageInflight;
  };
  const refreshSessions = async () => {
    sessBox.innerHTML = '';
    try {
      const sessions = unwrap(await sendMsg('auth.sessions', undefined, { timeout: 10000 }));
      // P1-3 口径（R1-product）：注册/登录的每次验证成功都建立会话并占 1 台设备额度，
      // 头部与注册欢迎语同一口径展示
      sessQuota.innerHTML = '';
      sessQuota.style.display = 'none';
      try {
        const u = await usageFetch();
        const devLimit = u && u.entitlements && u.entitlements.devices;
        if (devLimit != null) {
          sessQuota.style.display = '';
          sessQuota.append(t('acct.sessionsQuota', sessions.length, devLimit));
        }
      } catch { /* 用量不可得：仅隐藏口径行，不影响设备列表 */ }
      // 会话条目（令牌治理后 list-sessions 契约）：{id, createdAt, updatedAt, ipAddress,
      // userAgent, expiresAt, current(服务端标注)}——无 token 原值，吊销按 id（服务端桥接）
      for (const ses of sessions) {
        const row = el('div', { class: 'kt-row', style: 'align-items:center;margin:.3rem 0' });
        const label = el('span', { class: 'kt-hint', style: 'flex:1' },
          (ses.ipAddress || '—') + ' · ' + fmtTime(ses.createdAt || ses.updatedAt)
          + (ses.userAgent ? ' · ' + String(ses.userAgent).slice(0, 40) : '')
          + (ses.current ? ' · ' + t('acct.sessionNow') : ''));
        row.append(label);
        if (!ses.current) {
          const revokeBtn = el('button', { class: 'kt-btn danger' }, t('acct.revoke'));
          revokeBtn.addEventListener('click', async () => {
            try {
              // 契约：revoke-session 请求体 {id: sessionId}（服务端对本人会话桥接）
              unwrap(await sendMsg('auth.revokeSession', { id: ses.id }));
              toast(t('acct.sessionRevoked'), 'ok');
              refreshSessions();
            } catch (e) { toast(t('common.fail', e.message), 'error'); }
          });
          row.append(revokeBtn);
        }
        sessBox.append(row);
      }
      sessBox.append(el('p', { class: 'kt-hint' }, t('acct.sessionsHint')));
      if (sessions.length > 1) {
        const revokeAllBtn = el('button', { class: 'kt-btn danger' }, t('acct.revokeOthers'));
        revokeAllBtn.addEventListener('click', async () => {
          try {
            unwrap(await sendMsg('auth.revokeOthers'));
            toast(t('acct.othersRevoked'), 'ok');
            refreshSessions();
          } catch (e) { toast(t('common.fail', e.message), 'error'); }
        });
        sessBox.append(revokeAllBtn);
      }
    } catch (e) { if (isAccountPending(e)) return; inlineRetry(sessBox, e.message, refreshSessions); }
  };
  const security = el('div', { class: 'uc-sec', id: 'uc-security' },
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.changePwdTitle')),
      el('div', { class: 'kt-row' },
        el('div', { class: 'kt-field' }, el('label', {}, t('acct.oldPwd')), oldPwd),
        el('div', { class: 'kt-field' }, el('label', {}, t('acct.newPwd')), newPwd)),
      el('div', { class: 'kt-row' }, el('button', { class: 'kt-btn primary', onclick: function () { busy(this, async () => {
        cpMsg.innerHTML = '';
        try {
          // 服务端会话轮换：auth.js 已把响应中的新 token 落盘，前端只需刷新会话列表
          unwrap(await sendMsg('auth.changePassword', { oldPassword: oldPwd.value, newPassword: newPwd.value }));
          toast(t('acct.changePwdOk'), 'ok'); oldPwd.value = ''; newPwd.value = ''; refreshSessions();
        } catch (e) { cpMsg.appendChild(el('div', { class: 'kt-msg error' }, e.message)); }
      }); } }, t('acct.changePwdBtn'))), cpMsg),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.sessionsTitle')), sessQuota, sessBox));
  refreshSessions();

  // ---- 分区：订阅管理（B39 前移升级）：当前等级卡 + 权益用量明细 + 去升级/续费管理 ----
  const usageBox = el('div', {});
  const subBox = el('div', {});
  const upgradeBox = el('div', {});
  const billing = el('div', { class: 'uc-sec', id: 'uc-billing' },
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.sub.plan')), subBox),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.usageTitle')), usageBox),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.sub.manageTitle')), upgradeBox));

  // 权益用量明细（/api/v2/me/usage 合并响应；行格式与 b33 e2e 断言对齐：快照「count · bytes」、
  // 配额行、meta 行含服务端版本）
  const refreshUsage = async (bust) => {
    usageBox.innerHTML = '';
    try {
      const u = await usageFetch(bust);
      // 容量口径与服务端看板同源（R1-product P2-2）：usage.bytesUsed = AI 消息+快照
      // （WebDAV 字节不计入容量权益）；旧服务端缺该字段时回落本地合计
      const used = (u.usage && u.usage.bytesUsed != null) ? u.usage.bytesUsed
        : (u.snapshots ? u.snapshots.bytes : 0) + (u.aiSessions ? u.aiSessions.bytes : 0) + (u.davBytes || 0);
      const pct = u.quotaBytes ? Math.min(100, Math.round(used * 100 / u.quotaBytes)) : 0;
      const bar = el('div', { style: 'height:.5rem;border-radius:.25rem;background:var(--bg-tree,rgba(127,127,127,.2));overflow:hidden;margin:.3rem 0' });
      const fill = el('div', { style: `height:100%;width:${pct}%;background:var(--accent)` });
      bar.appendChild(fill);
      const line = (k, v) => el('div', { class: 'kt-row', style: 'justify-content:space-between;margin:.2rem 0' },
        el('span', { class: 'kt-hint' }, k), el('span', {}, v));
      usageBox.append(...[
        // 当日 AI 用量行（需求 §3.4 / MVP 对齐补齐）：与总览看板同源（usage 响应自带 ai）
        u.ai ? line(t('acct.uc.aiBoard'), `${u.ai.used} / ${u.ai.quota}`) : null,
        line(t('acct.usage.snapshots'), `${u.snapshots.count} · ${fmtBytes(u.snapshots.bytes)}`),
        line(t('acct.usage.ai'), `${u.aiSessions.count} · ${fmtBytes(u.aiSessions.bytes)}`),
        line(t('acct.usage.dav'), fmtBytes(u.davBytes)),
        line(t('acct.usage.tokens'), String(u.tokens)),
        bar,
        el('p', { class: 'kt-hint' }, t('acct.usage.quota', fmtBytes(used), fmtBytes(u.quotaBytes), pct)),
        el('p', { class: 'kt-hint' }, t('acct.usage.meta', new Date((u.createdAt || 0) * 1000).toLocaleString(), u.serverVersion)),
      ].filter(Boolean));
    } catch (e) {
      if (isAccountPending(e)) { renderPendingAccount(mainEl, session); return; }
      inlineRetry(usageBox, e.message, () => refreshUsage(true));
    }
  };
  refreshUsage();

  // 当前等级卡：等级徽标 / 订阅状态 / 到期时间 + 权益五项清单（含数值，CONTRACT §11.3）
  const paintCurrentPlan = (sub) => {
    subBox.innerHTML = '';
    const status = sub.status === 'expired' ? t('acct.sub.expired') : t('acct.sub.active');
    subBox.append(
      el('div', { class: 'kt-row', style: 'align-items:center' },
        el('span', { class: 'uc-badge plan', style: 'font-size:1.35rem' }, sub.planName || sub.plan || 'Free'),
        el('span', { class: 'uc-badge' + (sub.status === 'active' ? ' ok' : ' bad') }, status),
        sub.periodEnd > 0 ? el('span', { class: 'kt-hint' }, t('acct.sub.until') + ' ' + fmtTime(sub.periodEnd)) : null),
      el('div', { class: 'kt-hint', style: 'margin-top:.8rem' }, t('acct.sub.entList')),
      entListBox(sub.entitlements));
  };

  // 去升级 / 续费管理：free 显著位「升级 Pro」；pro 显示到期提示 + 续费管理——
  // 两者都打开弹出式订阅页（方案对照 → 渠道 → 确认下单）
  const paintUpgrade = (sub, plans, channels) => {
    upgradeBox.innerHTML = '';
    const isPro = sub.plan && sub.plan !== 'free' && sub.status === 'active';
    // onPaid：先 bust 共享 usage 缓存再刷新，权益（R1-visual #16）与看板即时同步，不等关弹层
    const openPlans = () => openSubscriptionDialog({ sub, plans, channels,
      onPaid: () => { usageFetch(true).catch(() => {}); refreshSub(); refreshUsage(); } });
    if (isPro) {
      upgradeBox.append(
        el('p', { class: 'kt-hint' }, sub.periodEnd > 0 ? t('acct.sub.expiryNote', fmtTime(sub.periodEnd)) : t('acct.sub.payHint')),
        el('div', { class: 'kt-row' },
          el('button', { class: 'kt-btn primary', onclick: openPlans }, t('acct.sub.manage'))));
    } else {
      upgradeBox.append(
        el('div', { class: 'kt-row', style: 'align-items:center' },
          el('button', { class: 'kt-btn primary uc-upgrade-big', onclick: openPlans }, t('acct.uc.upgrade')),
          el('span', { class: 'kt-hint' }, t('acct.sub.upgradeHint'))));
    }
    if (MOOX_BETA) upgradeBox.append(el('p', { class: 'kt-hint', style: 'margin-top:.6rem' }, t('acct.sub.sandboxNote')));
    const refreshBtn = el('button', { class: 'kt-btn', style: 'margin-top:.6rem' }, t('acct.sub.refresh'));
    refreshBtn.addEventListener('click', () => { usageFetch(true).catch(() => {}); refreshSub(); refreshUsage(); });
    upgradeBox.append(refreshBtn);
  };

  // v4.18 订阅视图 → B39 看板：一次 subscription.get（= /api/v2/me/usage 合并响应）驱动
  // 总览四卡 + 当前等级卡 + 去升级区；支付成功后由 onPaid 回调再次调用本函数
  // （usageFetch 单飞共享：同周期内与用量明细/设备口径行只打一次 /me/usage）
  const refreshSub = async (bust) => {
    let sub = null, plans = null, channels = [];
    try {
      sub = (await usageFetch(bust)) || {};
      try {
        const p = unwrap(await sendMsg('subscription.plans')) || {};
        plans = p.plans || {}; channels = Array.isArray(p.paymentChannels) ? p.paymentChannels : [];
      } catch { /* 目录拉取失败（S1 未实现 /api/v2/plans 等）：仍展示当前档看板 */ }
    } catch (e) {
      if (isAccountPending(e)) { renderPendingAccount(mainEl, session); return; }
      inlineRetry(subBox, t('acct.sub.local'), () => refreshSub(true));
      upgradeBox.innerHTML = '';
      paintSyncPlan(false);
      return;
    }
    // 套餐徽标；features.aiAssistant 仅用于顶栏 AI 入口显隐（ui.js），此处不消费
    if (sub.planName || sub.plan) { planBadge.textContent = sub.planName || sub.plan; planBadge.style.display = ''; }
    paintDash(sub);
    paintCurrentPlan(sub);
    paintUpgrade(sub, plans, channels);
    // 同步权益状态行：entitlements 明确双 false（订阅不含云同步）→ 数据与同步区常显「去升级」；
    // 权益字段缺失（旧服务端）不判阻塞，等实际 SYNC_NOT_IN_PLAN 再亮行
    const ent = sub.entitlements || null;
    paintSyncPlan(!!(ent && !ent.syncTabs && !ent.syncReadlater));
  };

  // ---- 总览看板（B39）：四张权益卡（uc-bar 三色阈值）+ 当前方案徽标行 ----
  // 数据一次取自 /api/v2/me/usage 的 entitlements + usage（§11.3）；旧服务端缺字段时按
  // 既有字段回落推导（ai.quota / tokens / quotaBytes / 快照字节），渐进迁移不阻塞渲染
  const paintDash = (sub) => {
    dash.innerHTML = '';
    const ent = sub.entitlements || {};
    const use = sub.usage || {};
    const isPro = sub.plan && sub.plan !== 'free' && sub.status === 'active';
    const aiQuota = ent.aiSummariesDaily != null ? ent.aiSummariesDaily : (sub.ai && sub.ai.quota) || 0;
    const aiUsed = use.aiUsedToday != null ? use.aiUsedToday : (sub.ai && sub.used) || 0;
    const devices = ent.devices != null ? ent.devices : sub.tokens || 0;
    const devActive = use.devicesActive != null ? use.devicesActive : sub.tokens || 0;
    const capacity = ent.capacityBytes != null ? ent.capacityBytes : sub.quotaBytes || 0;
    const bytes = use.bytesUsed != null ? use.bytesUsed
      : ((sub.snapshots && sub.snapshots.bytes) || 0) + ((sub.aiSessions && sub.aiSessions.bytes) || 0) + (sub.davBytes || 0);
    const syncOn = !!(ent.syncTabs || ent.syncReadlater);
    const pctOf = (used, limit) => (limit ? Math.min(100, Math.round(used * 100 / limit)) : 0);
    const goUpgrade = (e) => { e.stopPropagation(); if (showSecFn) showSecFn('billing'); };

    // AI 总结卡：今日 used / aiSummariesDaily；点击 → #/ai
    const aiPct = pctOf(aiUsed, aiQuota);
    // 设备卡：devicesActive / devices；点击 → 账号安全
    const devPct = pctOf(devActive, devices);
    // 容量卡：bytesUsed / capacityBytes（人性化单位）；点击 → 订阅管理
    const capPct = pctOf(bytes, capacity);

    dash.append(el('div', { class: 'uc-dashgrid' },
      entCard(t('acct.dash.ai'), `${aiUsed} / ${aiQuota}`, t('acct.dash.aiHint'), aiPct, () => { location.hash = '#/ai'; }),
      entCard(t('acct.dash.devices'), `${devActive} / ${devices}`, t('acct.dash.devicesHint'), devPct, () => { if (showSecFn) showSecFn('security'); }),
      entCard(t('acct.dash.sync'), syncOn ? t('acct.dash.syncOn') : t('acct.dash.syncOff'),
        t('acct.dash.syncDomains', ent.syncTabs ? '✓' : '—', ent.syncReadlater ? '✓' : '—'), null,
        () => { if (showSecFn) showSecFn('data'); },
        syncOn ? null : el('button', { class: 'kt-btn', onclick: goUpgrade }, t('acct.dash.goUpgrade'))),
      entCard(t('acct.dash.capacity'), fmtBytes(bytes), t('acct.dash.ofCapacity', fmtBytes(capacity)), capPct,
        () => { if (showSecFn) showSecFn('billing'); })));

    // 卡片下方：当前方案徽标（Free/Pro + 到期时间）+ 订阅状态行
    dash.append(el('div', { class: 'uc-planrow' },
      el('span', { class: 'uc-badge plan' }, sub.planName || sub.plan || 'Free'),
      sub.periodEnd > 0
        ? el('span', { class: 'kt-hint' }, t('acct.dash.planUntil', fmtTime(sub.periodEnd)))
        : el('span', { class: 'kt-hint' }, t('acct.dash.planFree')),
      el('span', { class: 'uc-badge' + (sub.status === 'active' ? ' ok' : ' bad') },
        sub.status === 'expired' ? t('acct.sub.expired') : t('acct.sub.active')),
      isPro ? el('span', { class: 'kt-hint' }, t('acct.sub.manageHint')) : null));
  };
  refreshSub();

  // ---- 分区：数据与同步（含同步权益状态行：订阅不含云同步 → 「去升级」常显） ----
  const sseLine = el('p', { class: 'kt-hint', id: 'acct-sse-state' });
  // 服务端状态检测（只读 /api/v2/health，不发任何凭据）
  const srvStateLine = el('span', { class: 'kt-hint', id: 'acct-srv-state' });
  const srvCheckBtn = el('button', { class: 'kt-btn', type: 'button' }, t('acct.srvCheck'));
  srvCheckBtn.addEventListener('click', async () => {
    const base = String(settings.accountServer || '').trim().replace(/\/$/, '');
    if (!/^https?:/i.test(base)) { srvStateLine.textContent = t('acct.srvNoServer'); return; }
    srvCheckBtn.disabled = true;
    srvStateLine.textContent = t('common.syncing');
    srvStateLine.style.color = '';
    const t0 = performance.now();
    let ok = false; let ver = '';
    try {
      const r = await httpFetch(base + '/api/v2/health', { timeoutMs: 6000 });
      ok = !!r.ok;
      if (ok) {
        try { const j = r.json || {}; ver = j.version || (j.data && j.data.version) || ''; } catch { /* 非 JSON 也算通 */ }
      }
    } catch { ok = false; }
    const ms = Math.round(performance.now() - t0);
    srvStateLine.textContent = ok ? t('acct.srvOk', ms, ver) : t('acct.srvFail');
    srvStateLine.style.color = ok ? '#30a46c' : '#d93025';
    srvCheckBtn.disabled = false;
  });

  const aiCloudChk = el('input', { type: 'checkbox', id: 'acct-aicloud' });
  aiCloudChk.checked = settings.aiCloudSync === 'on';
  aiCloudChk.addEventListener('change', async () => {
    await saveSettings({ aiCloudSync: aiCloudChk.checked ? 'on' : 'off' });
    toast(t('common.saved'), 'ok');
  });
  // 云服务卡（自设置页迁入）：30 分钟自动双向同步开关（语义同原 mkSeg on/off，改用开关样式）
  const acctAutoChk = el('input', { type: 'checkbox', id: 'acct-autosync' });
  acctAutoChk.checked = settings.accountAutoSync === 'on';
  acctAutoChk.addEventListener('change', async () => {
    await saveSettings({ accountAutoSync: acctAutoChk.checked ? 'on' : 'off' });
    toast(t('common.saved'), 'ok');
  });
  const dataSec = el('div', { class: 'uc-sec', id: 'uc-data' },
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.quickSync')),
      settings.lastSyncTime
        ? el('p', { class: 'kt-hint' }, t('acct.lastSync', fmtTime(settings.lastSyncTime), settings.lastSyncChannel === 'account' ? t('acct.channelAccount') : 'WebDAV'))
        : el('p', { class: 'kt-hint' }, t('acct.neverSynced')),
      sseLine,
      syncPlanLine,
      el('div', { class: 'kt-row', style: 'flex-wrap:wrap' },
        syncBtn(t('acct.webdavSync'), 'sync.webdav'),
        syncBtn(t('acct.acctSync'), 'sync.account'),
        el('a', { class: 'kt-btn', href: '#/options?tab=data' }, t('acct.syncSettings')))),
    // 云服务卡：账号云同步细粒度操作（上传/下载）+ 自动同步开关（N-101：已移除必 404 的「查看云端版本」入口）
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.cloudSvc')),
      el('label', { style: 'display:flex;align-items:center;gap:.4rem' }, acctAutoChk, t('opts.acctAutoSync')),
      el('div', { class: 'kt-row', style: 'flex-wrap:wrap;margin-top:.8rem' },
        syncBtn(t('opts.acctUp'), 'sync.account.push'),
        syncBtn(t('opts.acctDown'), 'sync.account.pull'))),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.aiCloudTitle')),
      el('label', { style: 'display:flex;align-items:center;gap:.4rem' }, aiCloudChk, t('acct.aiCloudRow')),
      el('p', { class: 'kt-hint' }, t('acct.aiCloudHint'))),
    // 服务端状态（2026-11-28）：服务端 /status 页已对非管理员关闭，状态信息改由插件内查看
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.srvStatus')),
      el('div', { class: 'kt-row', style: 'flex-wrap:wrap;align-items:center' }, srvCheckBtn, srvStateLine)));

  // ---- 分区：危险操作（注销为级联语义：云端数据全删 + 全部会话吊销 + 订单匿名化保留） ----
  // 主次分明（R1-visual #7 插件端同款整改）：「退出登录」是常规操作不算破坏性，降级为中性
  // ghost 按钮；「登出所有设备」「注销账号」保留 danger 描边——避免一排等权红按钮诱发误触
  const danger = el('div', { class: 'uc-sec', id: 'uc-danger' },
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.danger.title')),
      el('div', { class: 'kt-row', style: 'flex-wrap:wrap' },
        el('button', { class: 'kt-btn', type: 'button', 'data-action': 'account-logout', onclick: async function () { busy(this, async () => {
          const choice = await promptSessionExitConfirm({
            title: t('acct.logout'), message: t('acct.logoutLocalNotice'), okText: t('acct.logout'), danger: false,
          });
          if (!choice) return;
          try {
            // 顺序硬要求：先完成登出/会话吊销（服务端 sign-out + 本地清 kt_session + epoch bump），再可选清本机数据
            const serverLogoutOk = unwrap(await sendMsg('auth.logout'));
            if (choice.clearLocal && serverLogoutOk !== true) {
              toast(getLang() === 'en' ? 'Server sign-out failed — local data kept (not cleared)' : '服务端登出失败，已保留本机数据（未执行本地清除）', 'error');
              return;
            }
            if (choice.clearLocal) {
              await clearLocalDataAfterSignout();
              toast(t('acct.clearLocalDone'), 'ok');
              setTimeout(() => location.reload(), 200);
            } else {
              toast(t('toast.logoutOk'), 'ok');
              main().then(() => {});
            }
          } catch (e) { toast(t('common.fail', (e && e.message) || e), 'error'); }
        }); } }, t('acct.logout')),
        el('button', { class: 'kt-btn danger', onclick: async function () { busy(this, async () => {
          // 登出所有设备：吊销除当前外全部服务端会话后本地登出
          if (!(await confirmDialog(t('acct.uc.logoutAllConfirm'), { danger: true, okText: t('acct.uc.logoutAll') }))) return;
          try {
            unwrap(await sendMsg('auth.revokeOthers'));
            await sendMsg('auth.logout');
            toast(t('acct.uc.logoutAllOk'), 'ok'); main().then(() => {});
          } catch (e) { toast(t('common.fail', e.message), 'error'); }
        }); } }, t('acct.uc.logoutAll')))),
    el('div', { class: 'kt-card' }, el('h3', {}, t('acct.danger.sub')),
      el('p', { class: 'kt-hint' }, t('acct.danger.hint')),
      el('button', { class: 'kt-btn danger', type: 'button', 'data-action': 'account-delete', onclick: async () => {
        const choice = await promptSessionExitConfirm({
          title: t('acct.danger.btn'), message: t('acct.danger.confirm') + ' ' + t('acct.logoutLocalNotice'),
          okText: t('acct.danger.btn'), danger: true,
        });
        if (!choice) return;
        let pwd = null;
        try {
          const vals = await promptDialog(t('acct.danger.pwdTitle'), [{ label: t('acct.pwd'), type: 'password', value: '' }], { okText: t('acct.danger.btn') });
          pwd = vals && vals[0];
        } catch { pwd = null; }
        if (!pwd) return;
        try {
          // 先完成服务端注销与本机会话清除，再按勾选清理本机数据（不生成任何删除墓碑）
          unwrap(await sendMsg('auth.deleteAccount', { password: pwd }));
          if (choice.clearLocal) {
            await clearLocalDataAfterSignout();
            toast(t('acct.clearLocalDone'), 'ok');
            setTimeout(() => location.reload(), 200);
          } else {
            toast(t('acct.danger.done'), 'ok');
            main().then(() => {});
          }
        } catch (e) { toast(t('common.fail', e.message), 'error'); }
      } }, t('acct.danger.btn'))));

  // ---- 侧栏分区导航 + 组装（B39：「订阅管理」由第四位前移至第二位；状态记忆 sessionStorage） ----
  const SEC = [
    ['overview', t('acct.uc.overview')],
    ['billing', t('acct.uc.billing')],   // 订阅管理（等级/权益/用量 + 去升级）
    ['security', t('acct.uc.security')],
    ['data', t('acct.uc.data')],
    ['danger', t('acct.uc.danger')],
  ];
  const side = el('div', { class: 'uc-side' });
  const showSec = (id) => {
    side.querySelectorAll('.uc-navbtn').forEach((b) => b.classList.toggle('on', b.dataset.sec === id));
    mainEl.querySelectorAll('.uc-sec').forEach((s) => s.classList.toggle('on', s.id === 'uc-' + id));
    try { sessionStorage.setItem('mxUcSec', id); } catch { /* 忽略 */ }   // 导航状态记忆
  };
  showSecFn = showSec;   // 供看板「去升级」按钮跳转订阅分区
  for (const [id, label] of SEC) {
    side.appendChild(el('button', {
      type: 'button', class: 'uc-navbtn', 'data-sec': id,
      onclick: (e) => { showSec(e.currentTarget.dataset.sec); },
    }, label));
  }
  // 恢复记忆的分区（本会话内再次进入账号页回到上次位置；缺省总览）
  let initSec = 'overview';
  try {
    const saved = sessionStorage.getItem('mxUcSec');
    if (SEC.some(([sid]) => sid === saved)) initSec = saved;
  } catch { /* 忽略 */ }
  showSec(initSec);
  mainEl.append(el('div', { class: 'uc-wrap' }, side,
    el('div', { class: 'uc-main' }, profile, overview, billing, security, dataSec, danger)));

  paintSseStatus(sseLine).catch(() => {});
}

// 自启动已移除（B26 SPA）：由 js/app.js 路由统一 import + 调用 main() 并兜底错误

export { main };   // B26 SPA：由 js/app.js 路由调用
export { isAccountPending, renderPendingAccount };
