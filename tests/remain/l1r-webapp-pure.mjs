// L1R WebApp/Login 纯 Node 源码契约探针（ubuntu-latest，无需浏览器/网络）。
// fixed: 全部结构契约成立 -> rc=0；base(6e6fc2b): A-306/307/308/310/318 契约断言失败 -> rc=1 且 harnessError=false。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitResult } from '../ci/remain-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const APP_JS = path.join(ROOT, 'server', 'src', 'web', 'app', 'app.js');
const LOGIN_JS = path.join(ROOT, 'server', 'src', 'web', 'login', 'login.js');

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  const e = src.indexOf(endMarker, s < 0 ? 0 : s + startMarker.length);
  if (s < 0 || e < 0 || e <= s) throw new Error('marker slice missing: ' + startMarker);
  return src.slice(s, e);
}

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg || 'contract assertion failed');
}

const appSrc = fs.readFileSync(APP_JS, 'utf8');
const loginSrc = fs.readFileSync(LOGIN_JS, 'utf8');

const moveTabBody = sliceBetween(appSrc, 'function moveTab(', 'function addRl(');
const aiSummarizeBody = sliceBetween(appSrc, 'async function aiSummarize(', 'const fmtStamp');
const batchBody = sliceBetween(appSrc, 'async function batchAiSummarize(', '/* ---------- 渲染');
const mergeRemoteBody = sliceBetween(appSrc, 'function mergeRemote(', 'const PUSH_MAX_RETRY');

const checks = [];
async function runCheck(name, fn) {
  try {
    await fn();
    checks.push({ name, pass: true });
  } catch (e) {
    checks.push({ name, pass: false, error: String((e && e.message) || e).slice(0, 300) });
  }
}

await runCheck('A306-moveTab-recomputes-source-and-target-urls', async () => {
  assertCond(moveTabBody.includes('from.urls = listUrls(from);'), 'from.urls not derived');
  assertCond(moveTabBody.includes('to.urls = listUrls(to);'), 'to.urls not derived');
  assertCond(moveTabBody.indexOf('to.tabs.splice') < moveTabBody.indexOf('from.urls = listUrls(from);'), 'urls derived before splice');
});

await runCheck('A307-aiSummarize-relocates-item-in-current-snap', async () => {
  assertCond(aiSummarizeBody.includes('const itemId = it && it.id;'), 'itemId captured');
  assertCond(aiSummarizeBody.includes('String(x.id) === String(itemId)'), 'no id lookup by itemId');
  assertCond(aiSummarizeBody.includes('target.aiSummary = summary;'), 'summary not written to relocated target');
  assertCond(!aiSummarizeBody.includes('it.aiSummary = summary;'), 'still writes detached parameter reference');
});

await runCheck('A307-batch-loop-relocates-item-by-id', async () => {
  assertCond(batchBody.includes('String(x.id) === String(it.id)'), 'batch loop lacks id lookup');
  assertCond(batchBody.includes('target.aiSummary = summary;'), 'batch writes target summary');
  assertCond(!batchBody.includes('it.aiSummary = summary;'), 'batch still writes stale unread item reference');
});

await runCheck('A308-batch-run-token-created-before-models-await', async () => {
  const idxRun = batchBody.indexOf('batchAiAbort = run;');
  const idxModels = batchBody.indexOf("await api('/api/v2/ai/models')");
  assertCond(idxRun >= 0 && idxModels > idxRun, 'batchAiAbort run token not set synchronously before /models');
  assertCond(batchBody.includes('batchAiAbort !== run'), 'loop lacks run identity guard');
  assertCond(batchBody.includes('if (batchAiAbort === run)'), 'cleanup/counter lacks run identity guard');
});

await runCheck('A308-batch-stop-calls-controller-and-models-throw-cleaned', async () => {
  assertCond(batchBody.includes('batchAiAbort.abort.abort()'), 'stop branch must call AbortController.abort()');
  assertCond(batchBody.includes('modelsFailed = true;') && batchBody.includes('finally'), 'models failure path lacks guarded finally cleanup');
});

await runCheck('A318-mergeRemote-merges-non-tombstone-settings-by-lww', async () => {
  assertCond(mergeRemoteBody.includes('Object.entries(rs)'), 'remote.settings entries not iterated');
  assertCond(mergeRemoteBody.includes('SETTINGS_LWW_SKIP') && mergeRemoteBody.includes('ls[k] = v;'), 'settings LWW assignment missing');
  const skipSlice = sliceBetween(mergeRemoteBody, 'const SETTINGS_LWW_SKIP = new Set([', ']);');
  const mustSkip = ['accountServer', 'webdavUrl', 'webdavUser', 'webdavPath', 'aiBaseUrl', 'aiProviderActive',
    'updatedAt', 'lastSyncTime', 'lastSyncChannel', 'lastSyncVersion',
    'mxListTombstones', 'mxRlTombstones', 'settingsKeyAt', '_undecrypted', 'credTombstones'];
  for (const k of mustSkip) assertCond(skipSlice.includes("'" + k + "'"), 'skip key missing: ' + k);
});

await runCheck('A310-login-reg-email-input-listener-syncs-state-and-hint', async () => {
  const inputSlice = sliceBetween(loginSrc, "$('lg-reg-email').addEventListener('input'", "$('lg-reg-resend').addEventListener('click'");
  assertCond(inputSlice.includes("regEmail = $('lg-reg-email').value.trim();"), 'input listener does not sync regEmail');
  assertCond(inputSlice.includes("reg-code-hint"), 'input listener does not refresh reg-code-hint');
});

await runCheck('A310-login-resend-and-verify-prefer-current-input-email', async () => {
  const needle = "const email = $('lg-reg-email').value.trim() || regEmail;";
  assertCond(loginSrc.split(needle).length - 1 === 2, 'resend and doVerifyReg must both prefer current input value');
  assertCond(!loginSrc.includes("const email = regEmail || $('lg-reg-email').value.trim();"), 'stale regEmail-first fallback remains');
});

// 既有已关闭项护栏（fixed/base 均应通过，确保本批次修复未误伤 A-241 / A-209）
await runCheck('guard-A241-owner-mismatch-and-A209-explicit-next-preserved', async () => {
  assertCond(appSrc.includes('function snapshotOwnerMismatch(remote, uid = currentUid)'), 'A-241 snapshotOwnerMismatch missing');
  assertCond(mergeRemoteBody.includes('if (snapshotOwnerMismatch(remote))'), 'A-241 mergeRemote guard missing');
  assertCond(loginSrc.split("renderAccountGate('pending', { email, target: explicitNext(), root: card })").length - 1 === 2,
    'A-209 explicitNext pending gate sites changed');
  assertCond(!loginSrc.includes("target: '/app'"), 'unexpected hardcoded /app target');
});

const failedChecks = checks.filter((c) => !c.pass);
emitResult({
  id: 'l1r-webapp-pure',
  total: checks.length,
  passed: checks.length - failedChecks.length,
  failed: failedChecks.length,
  checks,
  failedChecks,
  harnessError: false,
}, failedChecks.length === 0, 1);
