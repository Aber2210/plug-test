// confirm-21-a independent A-310 probe: web login page registration email edited after signup.
// Serves real server/src/web/login/index.html + /web/** disk assets via Playwright route.fulfill on an https test origin,
// mocks only the auth HTTP endpoints, and drives real form fill/typing/click interactions.
import fs from 'node:fs';
import path from 'node:path';
import { assertCond } from './bg-harness.mjs';
import { loadPlaywright, resolveBrowserPath, sleep } from './browser-lib.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

async function runCheck(rec, name, fn) {
  try {
    const detail = await fn();
    rec.checks.push({ name, pass: true, harnessError: false, detail: detail || 'ok' });
  } catch (e) {
    rec.checks.push({
      name,
      pass: false,
      harnessError: !(e && e.isAssert),
      detail: String((e && e.message) || e).slice(0, 500),
      extra: (e && e.extra) || undefined,
    });
  }
}

export async function probeA310(rootDir) {
  const rec = { ledgerId: 'A-310', checks: [] };
  const webRoot = path.join(rootDir, 'server', 'src', 'web');
  const ORIGIN = 'https://moox-cf21a-login.test';
  const signupBodies = [];
  const resendBodies = [];
  const verifyBodies = [];

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ executablePath: resolveBrowserPath(), headless: true, timeout: 90000, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  context.setDefaultTimeout(10000);
  const pageErrors = [];
  pageErrors.length = 0;

  await context.route('**/*', async (route) => {
    const req = route.request();
    let u;
    try { u = new URL(req.url()); } catch { await route.abort(); return; }
    const pn = u.pathname;
    const sendJson = (status, obj) => route.fulfill({
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify(obj),
    });
    let parsed = {};
    try { parsed = req.postData() ? JSON.parse(req.postData()) : {}; } catch { parsed = {}; }

    if (pn === '/api/v2/auth/sign-up/email' && req.method() === 'POST') {
      signupBodies.push(parsed);
      return sendJson(200, { user: { id: 'u-cf21a', email: parsed.email }, token: 'tok-cf21a' });
    }
    if (pn.startsWith('/api/v2/auth/get-session')) {
      return sendJson(200, null);
    }
    if (pn === '/api/v2/auth/email-otp/send-verification-otp' && req.method() === 'POST') {
      resendBodies.push(parsed);
      return sendJson(200, { success: true });
    }
    if (pn === '/api/v2/auth/email-otp/verify-email' && req.method() === 'POST') {
      verifyBodies.push(parsed);
      return sendJson(200, { user: { id: 'u-cf21a', email: parsed.email, role: 'user', emailVerified: true }, token: 'tok-verified' });
    }
    if (pn.startsWith('/api/')) return sendJson(200, {});

    const fulfillFile = async (fp) => {
      const ext = path.extname(fp).toLowerCase();
      await route.fulfill({ status: 200, headers: { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' }, body: fs.readFileSync(fp) });
    };
    if (pn === '/login' || pn === '/login/' || pn === '/login.html') {
      return fulfillFile(path.join(webRoot, 'login', 'index.html'));
    }
    if (pn.startsWith('/web/')) {
      const rel = decodeURIComponent(pn.slice('/web/'.length));
      const fp = path.resolve(webRoot, rel);
      if (fp.startsWith(webRoot) && fs.existsSync(fp) && fs.statSync(fp).isFile()) return fulfillFile(fp);
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html><body id="landing">landing ok</body></html>' });
  });

  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));

  try {
    await page.goto(ORIGIN + '/login?next=/assistant', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.locator('#tab-reg').click({ timeout: 10000 });
    const email0 = 'oldtypo@example.test';
    await page.locator('#lg-reg-email').fill(email0);
    await page.locator('#lg-reg-pwd').fill('Passw0rd!234');
    await page.locator('#lg-reg-pwd2').fill('Passw0rd!234');
    await page.locator('#lg-reg-btn').click();

    // Wait for verify panel to appear (registration succeeded on both base and fixed)
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      const shown = await page.evaluate(() => !document.getElementById('reg-verify').hidden).catch(() => false);
      if (shown) break;
      await sleep(100);
    }
    const regVisible = await page.evaluate(() => !document.getElementById('reg-verify').hidden).catch(() => false);
    const hint0 = await page.locator('#reg-code-hint').textContent().catch(() => '');

    await runCheck(rec, '前置自检：注册成功进入 OTP 验证面板，初始提示与 regEmail 为首次注册邮箱，sign-up 请求邮箱正确', () => {
      assertCond(regVisible && signupBodies.length === 1 && signupBodies[0].email === 'oldtypo@example.test' && String(hint0).includes('oldtypo@example.test'),
        '注册初始状态不符预期: ' + JSON.stringify({ regVisible, signup: signupBodies, hint0 }));
      return { regVisible, hint0, signupEmail: signupBodies[0].email };
    });

    // Edit email once (fill) -> test input hint sync + resend
    await page.locator('#lg-reg-email').fill('corrected.one@example.test');
    await sleep(200);
    const hintAfterFill = await page.locator('#reg-code-hint').textContent().catch(() => '');

    await runCheck(rec, '变体 1（input 监听同步）：修改输入框邮箱后验证提示文案实时更新为新邮箱，不再提示发往旧邮箱', () => {
      assertCond(String(hintAfterFill).includes('corrected.one@example.test') && !String(hintAfterFill).includes('oldtypo@example.test'),
        '改邮箱后 #reg-code-hint 未同步新邮箱：实测提示=' + JSON.stringify(hintAfterFill), { hintAfterFill });
      return { hintAfterFill };
    });

    await runCheck(rec, '主复现 1（重发验证码）：注册后改邮箱再点「重发验证码」，请求发往新邮箱而非固定旧 regEmail', async () => {
      const before = resendBodies.length;
      await page.locator('#lg-reg-resend').click();
      const t1 = Date.now();
      while (Date.now() - t1 < 5000 && resendBodies.length === before) await sleep(80);
      await sleep(200);
      const sent = resendBodies[resendBodies.length - 1] || {};
      assertCond(resendBodies.length > before && sent.email === 'corrected.one@example.test' && sent.type === 'email-verification',
        '重发验证码仍发往旧邮箱：期望 corrected.one@example.test，实际请求体=' + JSON.stringify(sent), { sent });
      return { sentEmail: sent.email, sentType: sent.type };
    });

    await runCheck(rec, '主复现 2（变体二次编辑 + 键盘逐字输入 + Enter 提交 OTP 路径）：改邮箱后未点重发直接验证，verify-email 请求使用当前输入框新邮箱', async () => {
      const email3 = 'verify.now@example.test';
      const emailInput = page.locator('#lg-reg-email');
      await emailInput.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.type(email3);
      const domVal = await emailInput.inputValue();
      await page.locator('#lg-reg-otp').fill('739204');
      const before = verifyBodies.length;
      await page.locator('#lg-reg-otp').press('Enter');
      const t2 = Date.now();
      while (Date.now() - t2 < 5000 && verifyBodies.length === before) await sleep(80);
      const sent = verifyBodies[verifyBodies.length - 1] || {};
      assertCond(domVal === email3 && verifyBodies.length > before && sent.email === email3 && sent.otp === '739204',
        '验证请求未使用输入框新邮箱：DOM 值=' + domVal + '，verify-email 实际请求体=' + JSON.stringify(sent),
        { domVal, sent });
      return { domVal, verifyEmailSent: sent.email, otp: sent.otp };
    });
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
  rec.harnessError = rec.checks.some((c) => c.harnessError);
  rec.pass = rec.checks.every((c) => c.pass);
  rec.detail = rec.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'}:${c.name}`).join(' | ');
  return rec;
}
