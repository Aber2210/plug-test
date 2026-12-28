// 功能与方案（05 §2.5 + 权益模型改造 A，2026-11；R1-product P1-1 口径收敛，2026-11-04）：
// A 功能总开关组（admin 熔断层：生效 = 方案级 ∧ 全局，即时保存）+
// B 方案编辑（Free/Pro：名称/月价/年价 + 权益五项 + **方案级 features 四键**）
// + C 支付渠道勾选（品牌色描边）+ 生效提示。
// 数据源：GET /api/v2/admin/state（features 覆盖层 / plans（entitlements+features 合并形状）/
// payChannels 唯一读取通道，CONTRACT §10.9「读回通道 = state.plans」）；写：POST /api/v2/admin/config
// （plans[k].entitlements / plans[k].features 子集——服务端钳制/收敛，未提交键不改动）。
import { el } from '../../common.js';
import { t, currentLang } from '../i18n.js';
import { req, failMsg } from '../api.js';
import { card, skeleton, errorState, toast, switchEl, field, busyBtn, badge, modal } from '../ui.js';

export const id = 'features';
export const navKey = 'c.nav.features';
export const icon = 'features';

/** 功能键（features.ts DEFAULT_FEATURES 顺序）与双语说明 */
const FEATURE_KEYS = ['aiAssistant', 'autoOrganize', 'aiExport', 'integrations', 'migration'];
const FEATURE_I18N = {
  aiAssistant: ['c.f.aiAssistant', 'c.f.aiAssistantDesc'],
  autoOrganize: ['c.f.autoOrganize', 'c.f.autoOrganizeDesc'],
  aiExport: ['c.f.aiExport', 'c.f.aiExportDesc'],
  integrations: ['c.f.integrations', 'c.f.integrationsDesc'],
  migration: ['c.f.migration', 'c.f.migrationDesc'],
};
const CHANNELS = ['wechat', 'alipay'];
const CHANNEL_I18N = { wechat: 'c.f.wechat', alipay: 'c.f.alipay' };
/** 方案权益五项（entitlements）：数字三项 + 同步开关两项 */
const ENT_NUMS = [
  ['aiSummariesDaily', 'c.f.quota'],
  ['devices', 'c.f.devices'],
  ['capacityMB', 'c.f.capacityMB'],
];
const ENT_BOOLS = [
  ['syncTabs', 'c.f.syncTabs'],
  ['syncReadlater', 'c.f.syncReadlater'],
];

export async function render(container) {
  const body = el('div', {});
  container.append(body);
  body.replaceChildren(skeleton(6));

  const r = await req('/api/v2/admin/state');
  if (r.status === 401) return;
  if (!r.ok || !r.json) {
    body.replaceChildren(errorState(failMsg(r), () => render(container)));
    return;
  }
  const j = r.json;
  const features = { ...j.features };
  const payChannels = [...(j.payChannels ?? [])];
  const plans = j.plans ?? {}; // {free:{name,price,entitlements,features},pro:{…}}（合并后形状）

  /* ---------- A 功能总开关组（admin 熔断：即时保存；默认全开=不干预方案级承诺） ---------- */
  const featsBody = el('div', {});
  const featsState = el('div', { class: 'c-toolbar c-feats-state' });
  for (const k of FEATURE_KEYS) {
    const [lk, dk] = FEATURE_I18N[k];
    const overridden = features[k] === true || features[k] === false; // 覆盖层已显式落键
    const sw = switchEl(features[k] !== false, async (on) => {
      const prev = features[k];
      features[k] = on;
      const r2 = await req('/api/v2/admin/config', { method: 'POST', body: { features: { ...features } } });
      if (r2.ok) {
        toast(t('c.common.saved'));
        sw.root.querySelector('.c-uncov')?.remove(); // 已落键：去掉「默认放行」提示
        paintFeatsState();
      } else {
        features[k] = prev; // 失败回滚 UI
        sw.input.checked = prev !== false;
        toast(failMsg(r2), 'error');
      }
    }, t(lk), t(dk));
    // 总开关语义澄清：未显式落键 = 默认放行（方案级值生效）；显式关闭 = 全方案熔断
    if (!overridden) {
      const txt = sw.root.querySelector('.c-switch-text');
      txt?.append(el('span', { class: 'hint c-uncov', text: t('c.f.notCovered') }));
    }
    featsBody.append(sw.root);
  }

  /** 覆盖计数徽标（总开关层，只读提示） */
  function paintFeatsState() {
    const n = FEATURE_KEYS.filter((k) => features[k] === true || features[k] === false).length;
    featsState.replaceChildren(
      badge(t('c.f.covered', [String(n), String(FEATURE_KEYS.length)]), 'acc'),
      el('span', { class: 'hint', text: t('c.f.featuresHint') }),
    );
  }
  paintFeatsState();
  featsBody.append(featsState);

  /* ---------- B 方案编辑（名称/月价/年价 + 权益五项 + 方案级 features；数字校验 ≥0，aiSummariesDaily 允许 -1=不限） ---------- */
  const plansBody = el('div', {});
  const planCards = [];
  for (const [key, p] of Object.entries(plans)) {
    const nameInp = el('input', { class: 'inp', type: 'text', value: p.name ?? key, autocomplete: 'off' });
    const monthInp = el('input', { class: 'inp', type: 'number', min: '0', step: '0.1', value: String(p.price?.month ?? 0) });
    const yearInp = el('input', { class: 'inp', type: 'number', min: '0', step: '1', value: String(p.price?.year ?? 0) });
    const fName = field(t('c.f.name'), nameInp);
    const fMonth = field(t('c.f.monthPrice'), monthInp);
    const fYear = field(t('c.f.yearPrice'), yearInp);

    // 权益五项（改造 A：plans[k].entitlements；容量以 MB 编辑，提交时换算字节；旧 aiDailyQuota 读侧已映射）
    const ent = p.entitlements ?? {};
    const numInputs = {};
    const numFields = {};
    for (const [ek, lk] of ENT_NUMS) {
      const raw = ek === 'capacityMB' ? Math.round((ent.capacityBytes ?? 0) / (1024 * 1024)) : (ent[ek] ?? 0);
      // aiSummariesDaily（U-110 配额口径）：-1 = 不限、0 = 禁用、>0 = 每日上限；devices/capacityMB 仅 ≥0（0 语义各自不同，不混写）
      const aiQuotaHint = currentLang() === 'en'
        ? '0 = disabled, -1 = unlimited (for daily AI quota only)'
        : '0 = 禁用，-1 = 不限（仅 AI 每日次数）';
      const inp = el('input', {
        class: 'inp', type: 'number', min: ek === 'aiSummariesDaily' ? '-1' : '0', step: '1', value: String(raw),
        ...(ek === 'aiSummariesDaily' ? { title: aiQuotaHint } : {}),
      });
      numInputs[ek] = inp;
      numFields[ek] = field(t(lk), inp, ek === 'aiSummariesDaily' ? { hint: aiQuotaHint } : undefined);
    }
    // 同步双开关 + 方案级 features 四键（R1-product P1-1 恢复；布尔勾选，随保存合并提交）
    const boolState = {
      syncTabs: ent.syncTabs === true,
      syncReadlater: ent.syncReadlater === true,
    };
    const featState = {};
    const pf = p.features ?? {};
    for (const fk of FEATURE_KEYS) featState[fk] = pf[fk] !== false; // 内置值非 false 即视为开
    const boolRow = el('div', { class: 'c-matrix' });
    for (const [bk, lk] of ENT_BOOLS) {
      boolRow.append(el('label', { class: 'c-chip' },
        el('input', { type: 'checkbox', ...(boolState[bk] ? { checked: true } : {}), onchange: (e) => { boolState[bk] = e.target.checked; } }),
        el('span', { text: t(lk) })));
    }
    const featRow = el('div', { class: 'c-matrix' });
    for (const fk of FEATURE_KEYS) {
      const [lk] = FEATURE_I18N[fk];
      featRow.append(el('label', { class: 'c-chip', title: t('c.f.planFeatHint') },
        el('input', { type: 'checkbox', ...(featState[fk] ? { checked: true } : {}), onchange: (e) => { featState[fk] = e.target.checked; } }),
        el('span', { text: t(lk) })));
    }

    const sec = el('div', { class: 'c-plan-edit' },
      el('div', { class: 'c-plan-head' },
        el('code', { class: 'cell-mono', text: key }),
        badge(p.name ?? key, 'acc')),
      el('div', { class: 'c-form-grid' }, fName, fMonth, fYear, numFields.aiSummariesDaily, numFields.devices, numFields.capacityMB),
      el('div', { class: 'c-drawer-sec' },
        el('h4', { text: t('c.f.entitlements') }),
        boolRow),
      el('div', { class: 'c-drawer-sec' },
        el('h4', { text: t('c.f.planFeatures') }),
        featRow));
    planCards.push({ key, fName, fMonth, fYear, nameInp, monthInp, yearInp, numInputs, boolState, featState });
    plansBody.append(sec);
  }

  /* ---------- C 支付渠道勾选（品牌色描边） ---------- */
  const chansRow = el('div', { class: 'c-toolbar' });
  const chanInputs = {};
  for (const ch of CHANNELS) {
    const cb = el('input', { type: 'checkbox', 'data-ch': ch });
    cb.checked = payChannels.includes(ch);
    chanInputs[ch] = cb;
    chansRow.append(el('label', { class: 'c-chip' }, cb, el('span', { text: t(CHANNEL_I18N[ch]) })));
  }

  /* ---------- D 注册域名管控（CONTRACT §3.17，2026-11）：
   * 三模式单选 + 口径说明行 + 黑/白名单 chips 编辑器（回车添加/× 删除/重复非法就地红字/批量导入）
   * + 注册测试器（按未保存规则即时判定）+ 独立保存（busy 态 + 成功 toast，即时生效）。
   * 数据源：GET /api/v2/admin/state 的 signupDomains（归一后形状）；写：POST /api/v2/admin/config
   * （服务端 normalizeSignupDomains 再归一——客户端校验只为即时反馈，不承担权威性）。 */
  const SD_LIMIT = 500; // 单侧上限（与服务端 SIGNUP_DOMAIN_LIST_MAX 同源）
  const sd = j.signupDomains ?? {};
  const sdState = {
    mode: sd.mode === 'blacklist' || sd.mode === 'whitelist' ? sd.mode : 'off',
    blacklist: Array.isArray(sd.blacklist) ? [...sd.blacklist] : [],
    whitelist: Array.isArray(sd.whitelist) ? [...sd.whitelist] : [],
  };
  // 域名归一与形状校验（客户端镜像服务端 DOMAIN_RE：点分标签；小写、去前导 @）
  const SD_DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
  const sdNorm = (raw) => String(raw ?? '').trim().replace(/^@+/, '').toLowerCase();
  const sdValid = (d) => Boolean(d) && SD_DOMAIN_RE.test(d);
  const SD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const SD_MODE_KEY = { off: 'c.f.sd.modeOff', blacklist: 'c.f.sd.modeBlack', whitelist: 'c.f.sd.modeWhite' };

  /** 口径说明行（随模式单选动态解释规则；白名单模式+空名单=拒绝全部注册，B41-product 建议显式警示） */
  const sdScope = el('p', { class: 'hint c-sd-scope' });
  const sdWarn = el('p', { class: 'c-sd-warn' });
  function paintSdScope() {
    sdScope.textContent = t(sdState.mode === 'off' ? 'c.f.sd.scopeOff' : sdState.mode === 'blacklist' ? 'c.f.sd.scopeBlack' : 'c.f.sd.scopeWhite');
    // 白名单模式 + 空名单 → 拒绝全部注册（语义正确但极易误操作），就地红色警示
    const emptyAllowAll = sdState.mode === 'whitelist' && sdState.whitelist.length === 0;
    sdWarn.textContent = emptyAllowAll ? t('c.f.sd.warnEmptyWhite') : '';
    sdWarn.classList.toggle('show', emptyAllowAll);
  }

  /** 模式三态单选（radio chips：勾选只改本地状态与口径行，保存时才提交） */
  const sdModeRow = el('div', { class: 'c-sd-mode' });
  for (const m of ['off', 'blacklist', 'whitelist']) {
    const rb = el('input', { type: 'radio', name: 'sd-mode', value: m, ...(sdState.mode === m ? { checked: true } : {}) });
    rb.addEventListener('change', () => { if (rb.checked) { sdState.mode = m; paintSdScope(); paintSdTest(); } });
    sdModeRow.append(el('label', { class: 'c-chip' }, rb, el('span', { text: t(SD_MODE_KEY[m]) })));
  }
  // 口径行 + 白名单空名单警示行（挂载点；paintSdScope 由模式切换与 chips 增删共同驱动）

  /** 注册测试器输出（黑名单恒优先，与服务端 signupDomainVerdict 同语义） */
  const sdTestInp = el('input', { class: 'inp', type: 'text', placeholder: t('c.f.sd.testPh'), autocomplete: 'off', spellcheck: 'false' });
  const sdTestOut = el('p', { class: 'c-sd-test-out' });
  function paintSdTest() {
    const raw = sdTestInp.value.trim();
    sdTestOut.className = 'c-sd-test-out';
    sdTestOut.textContent = '';
    if (!raw) return;
    if (!SD_EMAIL_RE.test(raw)) {
      sdTestOut.classList.add('deny');
      sdTestOut.textContent = t('c.f.sd.test.invalid');
      return;
    }
    const d = sdNorm(raw.slice(raw.lastIndexOf('@') + 1));
    if (sdState.blacklist.includes(d)) {
      sdTestOut.classList.add('deny');
      sdTestOut.textContent = t('c.f.sd.test.blackHit');
      return;
    }
    if (sdState.mode === 'whitelist' && !sdState.whitelist.includes(d)) {
      sdTestOut.classList.add('deny');
      sdTestOut.textContent = t('c.f.sd.test.notInWhite');
      return;
    }
    sdTestOut.classList.add('ok');
    sdTestOut.textContent = t(sdState.mode === 'off' ? 'c.f.sd.test.allowOff' : 'c.f.sd.test.allow');
  }
  sdTestInp.addEventListener('input', paintSdTest);

  /**
   * 单侧域名 chips 编辑器：输入回车/按钮添加、× 删除；重复/非法域名就地红字（c-field-err 独立错误行）；
   * 批量导入走 modal（逗号/换行/分号分隔，逐条归一去重）；列表空态显示「暂无域名」提示。
   * 加载/错误态由页面级骨架与 errorState 承担（本卡数据来自 state 请求，无独立取数）。
   */
  function sdEditor(key) {
    const chipsBox = el('div', { class: 'c-chips' });
    const errLine = el('p', { class: 'c-field-err' });
    const paintChips = () => {
      chipsBox.replaceChildren();
      paintSdScope(); // 白名单空名单警示随 chips 增删联动（B41-product 建议）
      if (!sdState[key].length) {
        chipsBox.append(el('span', { class: 'c-chips-empty', text: t('c.f.sd.empty') }));
        return;
      }
      for (const d of sdState[key]) {
        const x = el('button', { class: 'c-dom-x', type: 'button', 'aria-label': t('c.common.delete'), text: '×' });
        x.addEventListener('click', () => {
          sdState[key] = sdState[key].filter((it) => it !== d);
          paintChips();
          paintSdTest();
        });
        chipsBox.append(el('span', { class: 'c-dom-chip ' + key }, el('code', { text: d }), x));
      }
    };
    const setErr = (msg) => { errLine.textContent = msg ?? ''; errLine.classList.toggle('show', Boolean(msg)); };
    const inp = el('input', { class: 'inp', type: 'text', placeholder: t('c.f.sd.addPh'), autocomplete: 'off', spellcheck: 'false' });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addOne(inp.value); } });
    const addOne = (raw) => {
      const d = sdNorm(raw);
      if (!sdValid(d)) { setErr(t('c.f.sd.val.domain')); return; }
      if (sdState[key].includes(d)) { setErr(t('c.f.sd.val.dup')); return; }
      if (sdState[key].length >= SD_LIMIT) { setErr(t('c.f.sd.limit')); return; }
      sdState[key] = [...sdState[key], d];
      inp.value = '';
      setErr('');
      paintChips();
      paintSdTest();
    };
    const openImport = () => {
      void modal({
        title: t('c.f.sd.importTitle'),
        fields: [{ key: 'domains', label: t('c.f.sd.importTitle'), type: 'textarea', placeholder: t('c.f.sd.importPh') }],
        confirmText: t('c.f.sd.import'),
        onConfirm: (vals) => {
          let added = 0, skipped = 0;
          for (const raw of String(vals.domains || '').split(/[\n,;，；]/)) {
            if (!raw.trim()) continue; // 空段不计（纯空行/纯分隔符）
            const d = sdNorm(raw);
            if (!sdValid(d) || sdState[key].includes(d) || sdState[key].length >= SD_LIMIT) { skipped += 1; continue; }
            sdState[key] = [...sdState[key], d];
            added += 1;
          }
          paintChips();
          paintSdTest();
          if (added) toast(skipped ? t('c.f.sd.imported', [String(added), String(skipped)]) : t('c.f.sd.importedClean', [String(added)]), skipped ? 'info' : 'success');
          else if (skipped) toast(t('c.f.sd.imported', ['0', String(skipped)]), 'error');
          return true;
        },
      });
    };
    const addBtn = el('button', { class: 'kt-btn', type: 'button', text: t('c.f.sd.add') });
    addBtn.addEventListener('click', () => addOne(inp.value));
    const impBtn = el('button', { class: 'kt-btn ghost', type: 'button', text: t('c.f.sd.import') });
    impBtn.addEventListener('click', openImport);
    const addRow = el('div', { class: 'c-sd-addrow' }, inp, addBtn, impBtn);
    inp.addEventListener('input', () => setErr('')); // 输入即清红字（与 field() 行为一致）
    paintChips();
    return el('div', { class: 'c-sd-list' },
      el('h4', { text: t(key === 'blacklist' ? 'c.f.sd.blacklist' : 'c.f.sd.whitelist') }),
      el('p', { class: 'hint', text: t(key === 'blacklist' ? 'c.f.sd.blackDesc' : 'c.f.sd.whiteDesc') }),
      chipsBox, addRow, errLine);
  }

  const edBlack = sdEditor('blacklist');
  const edWhite = sdEditor('whitelist');

  /** 保存域名管控（独立按钮：busy 态 + 成功 toast「已保存并即时生效」） */
  const sdSaveBtn = el('button', { class: 'kt-btn primary', text: t('c.f.sd.save') });
  sdSaveBtn.addEventListener('click', async () => {
    const release = busyBtn(sdSaveBtn);
    const r2 = await req('/api/v2/admin/config', {
      method: 'POST',
      body: { signupDomains: { mode: sdState.mode, blacklist: [...sdState.blacklist], whitelist: [...sdState.whitelist] } },
    });
    release();
    if (r2.ok) toast(t('c.common.saved'));
    else toast(failMsg(r2), 'error');
  });

  const sdBody = el('div', {},
    sdModeRow,
    sdScope,
    sdWarn,
    el('div', { class: 'c-sd-lists' }, edBlack, edWhite),
    el('div', { class: 'c-drawer-sec' },
      el('h4', { text: t('c.f.sd.tester') }),
      el('p', { class: 'hint', text: t('c.f.sd.testHint') }),
      sdTestInp,
      sdTestOut),
    el('div', { class: 'c-form-actions' },
      el('span', { class: 'hint', text: t('c.f.sd.effective') }),
      sdSaveBtn));
  paintSdScope();
  paintSdTest();

  /* ---------- E 登录页「说明」配置（UI1，2026-11-13 用户需求）：
   * 服务侧开关（enabled）+ 双语自定义文案（text 中文 / textEn 英文；英文界面取 textEn，为空回落 text）。
   * 数据源：GET /api/v2/admin/state 的 loginNote；写：POST /api/v2/admin/config（loginNote 键，
   * 服务端 normalizeLoginNote 归一 + 钳制 500 字）。enabled=false → 插件登录页隐藏该卡片；
   * 文案为空 → 插件回落内置说明文案。 */
  const ln = j.loginNote ?? {};
  const lnState = {
    enabled: ln.enabled !== false, // 未配置默认开（与内置可见行为一致）
    text: String(ln.text ?? ''),
    textEn: String(ln.textEn ?? ''),
  };
  const lnSwitch = switchEl(lnState.enabled, (on) => { lnState.enabled = on; }, t('c.f.ln.title'), t('c.f.ln.desc'));
  const lnText = el('textarea', { class: 'inp c-ln-text', rows: '3', maxlength: '500', placeholder: t('c.f.ln.textPh') });
  const lnTextEn = el('textarea', { class: 'inp c-ln-text', rows: '3', maxlength: '500', placeholder: t('c.f.ln.textEnPh') });
  lnText.value = lnState.text;
  lnTextEn.value = lnState.textEn;
  lnText.addEventListener('input', () => { lnState.text = lnText.value; });
  lnTextEn.addEventListener('input', () => { lnState.textEn = lnTextEn.value; });
  const lnSaveBtn = el('button', { class: 'kt-btn primary', text: t('c.f.ln.save') });
  lnSaveBtn.addEventListener('click', async () => {
    const release = busyBtn(lnSaveBtn);
    const r2 = await req('/api/v2/admin/config', { method: 'POST', body: { loginNote: { enabled: lnState.enabled, text: lnText.value, textEn: lnTextEn.value } } });
    release();
    if (r2.ok) toast(t('c.common.saved'));
    else toast(failMsg(r2), 'error');
  });
  const lnBody = el('div', {},
    lnSwitch.root,
    el('div', { class: 'c-form-grid' },
      field(t('c.f.ln.text'), lnText),
      field(t('c.f.ln.textEn'), lnTextEn)),
    el('div', { class: 'c-form-actions' },
      el('span', { class: 'hint', text: t('c.f.ln.effective') }),
      lnSaveBtn));

  /* ---------- 保存（方案 + 渠道合并一 POST；独立校验就地红字） ---------- */
  const saveBtn = el('button', { class: 'kt-btn primary', text: t('c.f.save') });
  saveBtn.addEventListener('click', async () => {
    let ok = true;
    const plansPatch = {};
    for (const pc of planCards) {
      pc.fName.setErr(''); pc.fMonth.setErr(''); pc.fYear.setErr('');
      const name = pc.nameInp.value.trim();
      if (!name) { pc.fName.setErr(t('c.f.val.name')); ok = false; }
      const month = pc.monthInp.value.trim();
      const year = pc.yearInp.value.trim();
      const nums = Object.fromEntries(ENT_NUMS.map(([ek]) => [ek, pc.numInputs[ek].value.trim()]));
      // 数字校验：月/年价 ≥0；权益数字除 aiSummariesDaily 允许 -1（不限）外均 ≥0（容量 MB → 字节换算在提交时做）
      for (const [raw, wrap] of [[month, pc.fMonth], [year, pc.fYear]]) {
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n) || n < 0) { wrap.setErr(t('c.f.val.num')); ok = false; }
      }
      for (const ek of ['aiSummariesDaily', 'devices', 'capacityMB']) {
        const raw = nums[ek];
        const n = Number(raw);
        const belowMin = ek === 'aiSummariesDaily' ? n < -1 : n < 0;
        if (raw === '' || !Number.isFinite(n) || belowMin) ok = false; // 权益数字仅阻止提交
      }
      if (!ok) continue;
      plansPatch[pc.key] = {
        name,
        price: { month: Number(month), year: Number(year) },
        entitlements: {
          aiSummariesDaily: Number(nums.aiSummariesDaily || 0),
          devices: Number(nums.devices || 0),
          syncTabs: pc.boolState.syncTabs === true,
          syncReadlater: pc.boolState.syncReadlater === true,
          capacityBytes: Math.round(Number(nums.capacityMB || 0) * 1024 * 1024),
        },
        // 方案级 features 四键（R1-product P1-1：方案承诺矩阵恢复；全局总开关取交集）
        features: Object.fromEntries(FEATURE_KEYS.map((fk) => [fk, pc.featState[fk] === true])),
      };
    }
    if (!ok) return;
    const channels = CHANNELS.filter((c) => chanInputs[c].checked);
    const release = busyBtn(saveBtn);
    const r2 = await req('/api/v2/admin/config', { method: 'POST', body: { plans: plansPatch, payChannels: channels } });
    release();
    if (r2.ok) toast(t('c.common.saved'));
    else toast(failMsg(r2), 'error');
  });

  body.replaceChildren();
  container.append(
    card(t('c.f.features'), { hint: t('c.f.featuresHint'), body: featsBody }), // A 功能开关组（05 §2.5A）
    card(t('c.f.plans'), { hint: t('c.f.plansHint'), body: plansBody }),
    card(t('c.f.channels'), { hint: t('c.f.channelsHint'), body: chansRow }),
    card(t('c.f.sd.title'), { hint: t('c.f.sd.hint'), body: sdBody }), // D 注册域名管控（§3.17）
    card(t('c.f.ln.card'), { hint: t('c.f.ln.cardHint'), body: lnBody }), // E 登录页「说明」配置（UI1）
    el('div', { class: 'c-form-actions' }, saveBtn),
  );
}
