// 邮件（05 §2.6）：驱动状态横幅（sandbox 落盘说明 / smtp 正常卡）+ SMTP 表单
//（host/port/secure/user/pass[只写，留空不变]/from）+ 发送测试（收件箱+按钮+结果就地反馈）。
// 数据源：R9 GET /api/v2/admin/mail（{driver,configured,smtp{host,port,secure,user,from,configured}}，
// pass 无键绝不回显）；写：PUT /api/v2/admin/mail（pass 空串=不变；host 置空=整体清除回落沙箱）；
// 测试：POST /api/v2/admin/mail/test {to}（400 SMTP_NOT_CONFIGURED / 502 SMTP_TEST_FAILED 就地展示）。
import { el } from '../../common.js';
import { t } from '../i18n.js';
import { req, failMsg } from '../api.js';
import { card, errorState, toast, field, busyBtn, switchEl, icon as ico } from '../ui.js';

export const id = 'mail';
export const navKey = 'c.nav.mail';
export const icon = 'mail';

export async function render(container) {
  const banner = el('div', {});
  const formBody = el('div', {});
  const testBody = el('div', {});
  container.append(banner, card(t('c.m.form'), { body: formBody }), card(t('c.m.test'), { body: testBody }));

  let smtpCache = null; // GET 摘要缓存（pass 永不在其中）

  const r = await req('/api/v2/admin/mail');
  if (r.status === 401) return;
  if (!r.ok || !r.json) {
    banner.replaceChildren(errorState(failMsg(r), () => render(container)));
    formBody.replaceChildren();
    testBody.replaceChildren();
    return;
  }
  const j = r.json;
  smtpCache = j.smtp ?? {};

  /* ---------- A 驱动状态横幅（G24：未配 SMTP → 沙箱横幅 + 表单可用） ---------- */
  if (j.driver === 'sandbox') {
    banner.append(el('div', { class: 'mx-warn c-err' }, ico('warn', 'c-ico'), el('span', { text: t('c.m.banner.sandbox') })));
  } else {
    banner.append(el('div', { class: 'mx-warn c-err c-ok-note' }, ico('mail', 'c-ico'),
      el('span', { text: t('c.m.banner.smtp', [smtpCache.host ?? '']) })));
  }

  /* ---------- B SMTP 表单 ---------- */
  const hostInp = el('input', { class: 'inp', type: 'text', value: smtpCache.host ?? '', placeholder: t('c.m.hostPh'), autocomplete: 'off', spellcheck: 'false' });
  const portInp = el('input', { class: 'inp', type: 'number', min: '1', max: '65535', step: '1', value: smtpCache.port ? String(smtpCache.port) : '' });
  const userInp = el('input', { class: 'inp', type: 'text', value: smtpCache.user ?? '', autocomplete: 'off', spellcheck: 'false' });
  // pass 只写：值永不清空回显——占位显示「已配置（不回显）」形态（G26：任何响应不回显 pass）
  const passInp = el('input', { class: 'inp', type: 'password', value: '', placeholder: smtpCache.configured ? t('c.ai.keyConfigured') : t('c.m.passPh'), autocomplete: 'new-password' });
  const fromInp = el('input', { class: 'inp', type: 'text', value: smtpCache.from ?? '', autocomplete: 'off', spellcheck: 'false' });
  const secureSw = switchEl(smtpCache.secure === true, null, t('c.m.secure'), t('c.m.secureDesc')); // 带标签开关（裸开关无语义）

  const fHost = field(t('c.m.host'), hostInp);
  const fPort = field(t('c.m.port'), portInp);
  const fUser = field(t('c.m.user'), userInp);
  const fPass = field(t('c.m.pass'), passInp, { hint: t('c.m.passHint') });
  const fFrom = field(t('c.m.from'), fromInp);
  const fSecure = field('', secureSw.root); // 开关自带文案行，无需外层 label

  const saveBtn = el('button', { class: 'kt-btn primary', text: t('c.m.save') });
  saveBtn.addEventListener('click', async () => {
    fHost.setErr(''); fPort.setErr('');
    const host = hostInp.value.trim();
    const portRaw = portInp.value.trim();
    const port = Number(portRaw);
    if (!portRaw || !Number.isInteger(port) || port < 1 || port > 65535) {
      fPort.setErr(t('c.m.val.port'));
      return;
    }
    const release = busyBtn(saveBtn);
    const r2 = await req('/api/v2/admin/mail', {
      method: 'PUT',
      body: {
        host, // host 置空 = 整体清除（回落沙箱驱动，R9 语义）
        port,
        secure: secureSw.input.checked,
        user: userInp.value.trim(),
        pass: passInp.value, // 空串 = 保持不变（只写）
        from: fromInp.value.trim(),
      },
    });
    release();
    if (r2.ok) {
      toast(t('c.common.saved'));
      passInp.value = '';
      passInp.placeholder = host ? t('c.ai.keyConfigured') : t('c.m.passPh');
      // 保存后驱动可能切换（host 置空/配置成功）——重放整页刷新横幅与形态
      rerender();
    } else {
      fHost.setErr(failMsg(r2));
      toast(failMsg(r2), 'error');
    }
  });

  const grid = el('div', { class: 'c-form-grid' }, fHost, fPort, fSecure, fUser, fPass, fFrom);
  formBody.replaceChildren(grid, el('div', { class: 'c-form-actions' }, saveBtn));

  /* ---------- C 发送测试（busy 态 + 结果就地，G25） ---------- */
  const toInp = el('input', { class: 'inp', type: 'email', placeholder: 'you@example.com', autocomplete: 'off' });
  const fTo = field(t('c.m.testTo'), toInp);
  const testBtn = el('button', { class: 'kt-btn', text: t('c.m.testBtn') });
  const testMsg = el('p', { class: 'c-field-err' }); // 成功绿/失败红共用行（class 切换，无行内样式）
  testBtn.addEventListener('click', async () => {
    fTo.setErr('');
    testMsg.className = 'c-field-err';
    const to = toInp.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      fTo.setErr(t('c.m.val.to'));
      return;
    }
    const release = busyBtn(testBtn, t('c.m.testing'));
    const r2 = await req('/api/v2/admin/mail/test', { method: 'POST', body: { to } });
    release();
    if (r2.ok) {
      testMsg.className = 'c-field-err show c-test-ok';
      testMsg.textContent = t('c.m.testOk');
      toast(t('c.m.testOk'));
    } else {
      // 400 SMTP_NOT_CONFIGURED / 502 SMTP_TEST_FAILED：服务端 message 就地展示
      testMsg.className = 'c-field-err show';
      testMsg.textContent = failMsg(r2, t('c.m.testFail'));
      toast(t('c.m.testFail'), 'error');
    }
  });
  testBody.replaceChildren(fTo, el('div', { class: 'c-form-actions' }, testBtn), testMsg);

  /** 保存后重放（驱动横幅/形态徽标随 smtpConfigured 变化；hash 不变，仅重渲染本页） */
  async function rerender() {
    container.replaceChildren();
    await render(container);
  }
}
