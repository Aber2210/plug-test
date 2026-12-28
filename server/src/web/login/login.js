// 登录页（U-101 / A-102）：密码登录 / 邮箱验证码登录 / 注册账号（OTP 验证） / 找回密码 + pending 专属引导；
// 读 ?next= 登录后回跳（仅同源相对路径，防开放重定向；默认无 next 时 admin→/console、普通用户→/app，非 admin 不去 /console）；
// 底部链接 /assistant 与公开 /api/v2/health。复用 common.js（t/api/errMsg/renderAccountGate/resolvePostLoginUrl）。
import {
  initTheme, getThemePref, setThemePref, t, toggleLang, api, errMsg,
  renderAccountGate, resolvePostLoginUrl,
} from '../common.js';

initTheme();

const $ = (id) => document.getElementById(id);
const card = $('lg-card');
const msg = $('lg-msg');
const tabs = [
  ['pwd', 'tab-pwd', 'pane-pwd', 'login.tabPwd'],
  ['otp', 'tab-otp', 'pane-otp', 'login.tabOtp'],
  ['reg', 'tab-reg', 'pane-reg', 'login.tabReg'],
  ['reset', 'tab-reset', 'pane-reset', 'login.tabReset'],
];

/* ---------- 静态文案（100% t()） ---------- */
$('brand').textContent = t('login.brand');
$('lg-title').textContent = t('login.title');
$('lg-sub').textContent = t('login.sub');
$('l-email').textContent = t('auth.email');
$('l-pwd').textContent = t('auth.password');
$('lg-btn').textContent = t('auth.login');

$('l-otp-email').textContent = t('auth.email');
$('l-otp').textContent = t('auth.otp');
$('lg-otp-send').textContent = t('auth.sendCode');
$('lg-otp-btn').textContent = t('auth.login');

$('l-reg-email').textContent = t('auth.email');
$('l-reg-pwd').textContent = t('login.newPwdRule');
$('l-reg-pwd2').textContent = t('login.confirmPwd');
$('l-reg-otp').textContent = t('auth.otp');
$('lg-reg-btn').textContent = t('auth.register');
$('lg-reg-verify-btn').textContent = t('login.verifyAndLogin');
$('lg-reg-resend').textContent = t('login.resendCode');

$('l-reset-email').textContent = t('auth.email');
$('l-reset-otp').textContent = t('auth.otp');
$('l-reset-pwd').textContent = t('login.newPwdRule');
$('lg-reset-send').textContent = t('auth.sendCode');
$('lg-reset-btn').textContent = t('login.resetSubmit');

$('lg-reg').textContent = t('login.registerHint');
$('lnk-ai').textContent = t('login.openAi');
$('lnk-status').textContent = t('login.toStatus');
$('lg-lang').textContent = t('nav.lang');
$('lg-lang').addEventListener('click', toggleLang);
document.documentElement.lang = currentLangTag();
document.title = 'Moox · ' + t('auth.login');
function currentLangTag() { try { return localStorage.getItem('mxWebLang') === 'en' ? 'en' : 'zh-CN'; } catch { return 'zh-CN'; } }

/* ---------- 主题三态按钮 ---------- */
const THEME_ICON = { auto: '◐', light: '☀', dark: '☾' };
function paintThemeBtn() {
  const p = getThemePref();
  $('lg-theme').textContent = THEME_ICON[p] ?? THEME_ICON.auto;
  $('lg-theme').title = t('nav.theme') + ': ' + p;
}
paintThemeBtn();
$('lg-theme').addEventListener('click', () => {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(getThemePref()) + 1) % order.length];
  setThemePref(next);
  paintThemeBtn();
});

/* ---------- 模式切换 ---------- */
let mode = 'pwd';
function switchMode(nextMode) {
  mode = nextMode;
  for (const [m, tabId, paneId] of tabs) {
    $(tabId).classList.toggle('on', m === mode);
    $(tabId).setAttribute('aria-selected', m === mode ? 'true' : 'false');
    $(paneId).hidden = m !== mode;
  }
  setMsg('');
}
for (const [m, tabId, , key] of tabs) {
  $(tabId).textContent = t(key);
  $(tabId).addEventListener('click', () => switchMode(m));
}
$('lg-reg').addEventListener('click', () => { switchMode('reg'); $('lg-reg-email').focus(); });

/* ---------- next 参数：仅同源相对路径（/ 开头且非 //、不含 \），默认 fallback /app ---------- */
function rawNext() { return new URLSearchParams(location.search).get('next') ?? ''; }
function isValidNext(raw) { return !/[\u0000-\u001f\u007f]/.test(raw) && raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\'); }
function safeNext() { return isValidNext(rawNext()) ? rawNext() : '/app'; }
function explicitNext() { return isValidNext(rawNext()) ? rawNext() : ''; }
function landingFor(role) { return resolvePostLoginUrl(role, explicitNext()); }

/* ---------- 消息与 busy 态 ---------- */
let busy = false;
function setMsg(text, isErr = true) {
  msg.textContent = text || '';
  msg.classList.toggle('err', Boolean(text) && isErr);
}

async function withBusy(btn, busyText, idleText, fn) {
  if (busy) return;
  busy = true;
  btn.disabled = true;
  btn.textContent = busyText;
  try {
    await fn();
  } finally {
    busy = false;
    btn.disabled = false;
    btn.textContent = idleText;
  }
}

async function fetchSessionUser() {
  try {
    const s = await api('/api/v2/auth/get-session');
    return s.ok && s.json ? s.json.user : null;
  } catch { return null; }
}

/** 登录/验证成功统一分流：pending→待审核专属视图；banned→停用提示；其余按角色 + next 安全落地 */
async function finishLogin(user, fallbackEmail) {
  const u = user || await fetchSessionUser();
  if (u && (u.banned === true || u.role === 'banned')) {
    setMsg(t('login.err.banned'));
    return;
  }
  if (u && u.role === 'pending') {
    renderAccountGate('pending', {
      email: u.email || fallbackEmail || '',
      target: explicitNext(),
      root: card,
    });
    return;
  }
  location.replace(landingFor(u?.role));
}

function showAuthError(r) {
  const code = r.json?.error?.code || r.json?.code || '';
  if (code === 'INVALID_EMAIL_OR_PASSWORD') setMsg(t('login.err.invalid'));
  else if (code === 'EMAIL_NOT_VERIFIED') setMsg(t('login.err.unverified'));
  else if (code === 'BANNED_USER' || code === 'ACCOUNT_DISABLED') setMsg(t('login.err.banned'));
  else if (code === 'INVALID_OTP') setMsg(t('login.err.otp'));
  else if (code === 'USER_ALREADY_EXISTS') setMsg(t('login.err.exists'));
  else if (code === 'PASSWORD_TOO_SHORT') setMsg(t('login.err.pwdWeak'));
  else if (code === 'ACCOUNT_PENDING') {
    renderAccountGate('pending', {
      email: $('lg-email').value.trim(),
      target: explicitNext(),
      root: card,
    });
  } else if (r.status === 429) {
    const wait = Number(r.headers?.get?.('retry-after') ?? '0') || 0;
    setMsg(t('login.err.rateLimited', [String(wait || 60)]));
  } else setMsg(errMsg(r, t('login.err.generic')));
}

function validPassword(pwd) { return pwd.length >= 8 && /[a-zA-Z]/.test(pwd) && /\d/.test(pwd); }

/* ---------- 1. 密码登录 ---------- */
async function doLogin() {
  const email = $('lg-email').value.trim();
  const pwd = $('lg-pwd').value;
  setMsg('');
  if (!email) { setMsg(t('login.needEmail')); $('lg-email').focus(); return; }
  if (!pwd) { setMsg(t('login.needPwd')); $('lg-pwd').focus(); return; }
  await withBusy($('lg-btn'), t('login.signing'), t('auth.login'), async () => {
    try {
      const r = await api('/api/v2/auth/sign-in/email', { method: 'POST', body: { email, password: pwd } });
      if (r.ok) {
        const code = r.json?.error?.code || r.json?.code || '';
        if (code === 'ACCOUNT_PENDING') showAuthError(r);
        else await finishLogin(r.json?.user?.role ? r.json.user : null, email);
        return;
      }
      showAuthError(r);
    } catch (e) {
      if (e?.kind === 'timeout' || e?.kind === 'abort') setMsg(e.message); else setMsg(t('login.err.generic'));
    }
  });
}
$('pane-pwd').addEventListener('submit', (e) => { e.preventDefault(); void doLogin(); });

/* ---------- 2. 验证码登录（type:'sign-in' 发码 + /sign-in/email-otp） ---------- */
async function doSendOtp(btn) {
  const email = $('lg-otp-email').value.trim();
  if (!email) { setMsg(t('login.needEmail')); $('lg-otp-email').focus(); return; }
  setMsg('');
  await withBusy(btn, t('auth.sending'), t('auth.sendCode'), async () => {
    try {
      const r = await api('/api/v2/auth/email-otp/send-verification-otp', { method: 'POST', body: { email, type: 'sign-in' } });
      if (r.ok) setMsg(t('auth.codeSent'), false);
      else showAuthError(r);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
}
$('lg-otp-send').addEventListener('click', () => void doSendOtp($('lg-otp-send')));

async function doOtpLogin() {
  const email = $('lg-otp-email').value.trim();
  const otp = $('lg-otp').value.trim();
  if (!email) { setMsg(t('login.needEmail')); $('lg-otp-email').focus(); return; }
  if (!otp) { setMsg(t('login.needOtp')); $('lg-otp').focus(); return; }
  setMsg('');
  await withBusy($('lg-otp-btn'), t('login.signing'), t('auth.login'), async () => {
    try {
      const r = await api('/api/v2/auth/sign-in/email-otp', { method: 'POST', body: { email, otp } });
      if (r.ok) { await finishLogin(r.json?.user?.role ? r.json.user : null, email); return; }
      if ((r.json?.error?.code || r.json?.code) === 'ACCOUNT_PENDING') {
        renderAccountGate('pending', { email, target: explicitNext(), root: card });
        return;
      }
      showAuthError(r);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
}
$('pane-otp').addEventListener('submit', (e) => { e.preventDefault(); void doOtpLogin(); });

/* ---------- 3. 注册：sign-up/email → verify-email（服务端决定是否需要验证与审批） ---------- */
let regEmail = '';
async function doRegister() {
  const email = $('lg-reg-email').value.trim();
  const pwd = $('lg-reg-pwd').value;
  const pwd2 = $('lg-reg-pwd2').value;
  setMsg('');
  if (!email) { setMsg(t('login.needEmail')); $('lg-reg-email').focus(); return; }
  if (!validPassword(pwd)) { setMsg(t('login.err.pwdWeak')); $('lg-reg-pwd').focus(); return; }
  if (pwd !== pwd2) { setMsg(t('auth.pwdMismatch')); $('lg-reg-pwd2').focus(); return; }
  await withBusy($('lg-reg-btn'), t('auth.sending'), t('auth.register'), async () => {
    try {
      const r = await api('/api/v2/auth/sign-up/email', {
        method: 'POST',
        body: { email, password: pwd, name: email.split('@')[0] || email },
      });
      if (!r.ok) { showAuthError(r); return; }
      regEmail = email;
      // 极少数实例若注册接口直接建立会话（无验证/自动审批），立即按会话角色落地或进入待审核视图
      const active = await fetchSessionUser();
      if (active) { await finishLogin(active, email); return; }
      $('reg-verify').hidden = false;
      $('reg-code-hint').textContent = t('login.regVerifyHint', [email]);
      setMsg(t('auth.codeSent'), false);
      $('lg-reg-otp').focus();
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
}
$('pane-reg').addEventListener('submit', (e) => { e.preventDefault(); void doRegister(); });
$('lg-reg-email').addEventListener('input', () => {
  regEmail = $('lg-reg-email').value.trim();
  if (!$('reg-verify').hidden && regEmail) {
    $('reg-code-hint').textContent = t('login.regVerifyHint', [regEmail]);
  }
});

$('lg-reg-resend').addEventListener('click', async () => {
  const email = $('lg-reg-email').value.trim() || regEmail;
  if (!email) { setMsg(t('login.needEmail')); return; }
  regEmail = email;
  $('reg-code-hint').textContent = t('login.regVerifyHint', [email]);
  await withBusy($('lg-reg-resend'), t('auth.sending'), t('login.resendCode'), async () => {
    try {
      const r = await api('/api/v2/auth/email-otp/send-verification-otp', { method: 'POST', body: { email, type: 'email-verification' } });
      if (r.ok) setMsg(t('auth.codeSent'), false);
      else showAuthError(r);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
});

async function doVerifyReg() {
  const email = $('lg-reg-email').value.trim() || regEmail;
  if (email) {
    regEmail = email;
    $('reg-code-hint').textContent = t('login.regVerifyHint', [email]);
  }
  const otp = $('lg-reg-otp').value.trim();
  if (!otp) { setMsg(t('login.needOtp')); $('lg-reg-otp').focus(); return; }
  setMsg('');
  await withBusy($('lg-reg-verify-btn'), t('auth.sending'), t('login.verifyAndLogin'), async () => {
    try {
      const r = await api('/api/v2/auth/email-otp/verify-email', { method: 'POST', body: { email, otp } });
      if (r.ok) {
        const u = r.json?.user || (await fetchSessionUser());
        await finishLogin(u, email);
        return;
      }
      if ((r.json?.error?.code || r.json?.code) === 'ACCOUNT_PENDING') {
        renderAccountGate('pending', { email, target: explicitNext(), root: card });
        return;
      }
      showAuthError(r);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
}
$('lg-reg-verify-btn').addEventListener('click', (e) => { e.preventDefault(); void doVerifyReg(); });
$('lg-reg-otp').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void doVerifyReg(); }
});

/* ---------- 4. 找回密码：request-password-reset → email-otp/reset-password ---------- */
$('lg-reset-send').addEventListener('click', async () => {
  const email = $('lg-reset-email').value.trim();
  if (!email) { setMsg(t('login.needEmail')); $('lg-reset-email').focus(); return; }
  setMsg('');
  await withBusy($('lg-reset-send'), t('auth.sending'), t('auth.sendCode'), async () => {
    try {
      const r = await api('/api/v2/auth/email-otp/request-password-reset', { method: 'POST', body: { email } });
      if (r.ok) setMsg(t('auth.codeSent'), false);
      else showAuthError(r);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
});

async function doReset() {
  const email = $('lg-reset-email').value.trim();
  const otp = $('lg-reset-otp').value.trim();
  const pwd = $('lg-reset-pwd').value;
  if (!email) { setMsg(t('login.needEmail')); return; }
  if (!otp) { setMsg(t('login.needOtp')); return; }
  if (!validPassword(pwd)) { setMsg(t('login.err.pwdWeak')); return; }
  setMsg('');
  await withBusy($('lg-reset-btn'), t('auth.sending'), t('login.resetSubmit'), async () => {
    try {
      const r = await api('/api/v2/auth/email-otp/reset-password', { method: 'POST', body: { email, otp, password: pwd } });
      if (!r.ok) { showAuthError(r); return; }
      switchMode('pwd');
      $('lg-email').value = email;
      $('lg-pwd').value = '';
      setMsg(t('login.resetDone'), false);
    } catch (e) { setMsg(e?.message && e.kind ? e.message : t('login.err.generic')); }
  });
}
$('pane-reset').addEventListener('submit', (e) => { e.preventDefault(); void doReset(); });

/* ---------- 启动探测：已登录 pending 会话直接展示同一待审核专属引导（不自动轮询） ---------- */
(async () => {
  try {
    const u = await fetchSessionUser();
    if (u && u.role === 'pending') {
      renderAccountGate('pending', { email: u.email || '', target: explicitNext(), root: card });
    }
  } catch { /* 会话探测失败不阻塞登录表单 */ }
})();
