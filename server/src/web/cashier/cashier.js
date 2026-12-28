// 沙箱收银台（/cashier/:orderId#t=<sandboxToken>）：
// - 一次性票据走 URL hash（不进服务端访问日志），页面读取后以 X-Sandbox-Token 头调 ticket；
// - 「模拟支付成功」= POST /api/v2/pay/sandbox/:id/complete（cookie 登录态 + 订单归属 + 票据）；
// - 未登录 → 内嵌登录表单（better-auth cookie 会话）；支付成功后票据即焚（服务端置空）。
import { initTheme, t, el, api, errMsg, toast, currentLang } from '../common.js';

initTheme();
document.getElementById('back-link').textContent = t('cashier.back');

const rawOrderId = location.pathname.split('/').pop() || '';
let orderId = rawOrderId;
try { orderId = decodeURIComponent(rawOrderId); } catch { orderId = rawOrderId; }
// 票据只在 hash 中：location.hash = #t=xxx（若旧链接用 ?t= 也兼容读取——但服务端不下发该形态）
let token = '';
try {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  token = h.get('t') ?? '';
  if (!token) token = new URLSearchParams(location.search).get('t') ?? '';
} catch { /* 忽略 */ }

const card = document.getElementById('card');
const CH_NAME = { wechat: currentLang() === 'en' ? 'WeChat Pay' : '微信支付', alipay: currentLang() === 'en' ? 'Alipay' : '支付宝' };

function paintError(msg) {
  card.replaceChildren(
    el('h2', { text: t('cashier.title') }),
    el('p', { class: 'hint', text: msg }),
    el('p', {}, el('a', { href: '/', text: t('cashier.back') })),
  );
}

async function fetchTicket() {
  return api(`/api/v2/pay/sandbox/${encodeURIComponent(orderId)}/ticket`, {
    headers: { 'X-Sandbox-Token': token },
  });
}

/** 登录表单（better-auth email/password → cookie 会话） */
function paintLogin(retry) {
  card.replaceChildren(
    el('h2', { text: t('cashier.needLogin') }),
  );
  const email = el('input', { type: 'email', class: 'inp', placeholder: t('auth.email'), autocomplete: 'email' });
  const pwd = el('input', { type: 'password', class: 'inp', placeholder: t('auth.password'), autocomplete: 'current-password' });
  const msg = el('p', { class: 'hint' });
  const btn = el('button', {
    class: 'kt-btn primary',
    text: t('auth.login'),
    onclick: async () => {
      if (!email.value.trim() || !pwd.value) { msg.textContent = t('auth.needEmailPwd'); return; }
      btn.disabled = true;
      try {
        const r = await api('/api/v2/auth/sign-in/email', { method: 'POST', body: { email: email.value.trim(), password: pwd.value } });
        if (!r.ok) { msg.textContent = errMsg(r, 'HTTP ' + r.status); return; }
        await retry();
      } catch (e) {
        msg.textContent = (e && e.message) || 'Network error';
      } finally {
        btn.disabled = false;
      }
    },
  });
  const field = (labelText, input) => el('div', { class: 'kt-field' }, el('label', { text: labelText }), input);
  card.append(field(t('auth.email'), email), field(t('auth.password'), pwd), btn, msg);
}

/** 已登录：拉订单票据并渲染收银台 */
async function boot() {
  if (!orderId) return paintError(t('cashier.badTicket'));
  if (!token) return paintError(t('cashier.badTicket'));
  let r;
  try {
    r = await fetchTicket();
  } catch (e) {
    paintError((e && e.message) || 'Network error');
    return;
  }
  if (r.status === 401) { paintLogin(boot); return; }
  if (r.status === 403) { paintError(errMsg(r, t('cashier.badTicket'))); return; }
  if (!r.ok || !r.json?.order) { paintError(errMsg(r, 'HTTP ' + r.status)); return; }
  const o = r.json.order;
  paintOrder(o);
}

function paintOrder(o) {
  const chName = CH_NAME[o.channel] ?? o.channel;
  const badge = el('span', { class: 'uc-badge acc', text: `${chName} · ${t('cashier.sandbox')}` });
  const amount = el('div', { class: 'cashier-amount', text: `¥${o.amount}` });
  const meta = el('div', { class: 'hint', text: `${String(o.plan).toUpperCase()} · ${o.period === 'year' ? (currentLang() === 'en' ? 'yearly' : '年付') : (currentLang() === 'en' ? 'monthly' : '月付')} · ${o.id}` });
  const qr = el('div', { class: 'qr' },
    el('b', { text: t('cashier.qrPlaceholder') }),
    el('span', { text: t('cashier.qrNote', [chName]) }),
    el('span', { text: `${location.origin}/cashier/${orderId}` }));

  const statusLine = el('div', { class: 'hint' });
  const paidLabel = el('b', { text: t('cashier.paid'), style: 'color:var(--ok)' });
  if (o.status === 'paid') {
    statusLine.append(t('cashier.status') + ': ', paidLabel);
  } else if (o.status !== 'pending') {
    statusLine.append(t('cashier.status') + ': ', el('b', { text: o.status, style: 'color:var(--danger)' }));
  } else {
    statusLine.append(t('cashier.status') + ': ', el('b', { text: t('cashier.pending') }));
  }

  card.replaceChildren(badge, amount, meta, qr, statusLine);

  if (o.status === 'pending') {
    const payBtn = el('button', {
      class: 'kt-btn primary',
      text: t('cashier.payBtn'),
      onclick: async () => {
        payBtn.disabled = true;
        try {
          const res = await api(`/api/v2/pay/sandbox/${encodeURIComponent(orderId)}/complete`, {
            method: 'POST',
            body: { sandboxToken: token },
          });
          if (res.ok) {
            statusLine.replaceChildren(t('cashier.status') + ': ', paidLabel);
            payBtn.remove();
            toast(t('cashier.paid'));
          } else {
            toast(errMsg(res, 'HTTP ' + res.status), false);
          }
        } catch (e) {
          toast((e && e.message) || 'Network error', false);
        } finally {
          if (payBtn.isConnected) payBtn.disabled = false;
        }
      },
    });
    card.append(payBtn);
  }
  card.append(el('p', { class: 'hint', text: currentLang() === 'en'
    ? 'Sandbox only — wire a real gateway via the PaymentGateway seam before production.'
    : '沙箱演示链路 —— 生产前请经 PaymentGateway 接缝接入真实网关。' }));
}

boot();
