// Moox 设置页（v4.18 瘦身）：通用（外观/系统/标签浏览/稍后阅读）/ 数据管理（同步服务器·WebDAV·导入导出）
// 约定（P3-3）：各面板闭包持有 settings 快照；凡是 saveSettings 后还要复用闭包值的地方，
// AI 面板曾因漏赋值踩过坑（R10 审计修复），review 时按此检查。
import { el, applyThemeV2, tabsWidget, toast, unwrap, sendMsg, fmtTime, renderHeader, promptDialog, THEME_PRESETS, t, confirmDialog } from './ui.js';
import { MOOX_ENV, getSettings, saveSettings, storageSet, MOOX_CLOUD, MOOX_SETTING_KEYS, watchRemoteSync, normalizeListId,
         httpFetch, now, nextListId, uid, fmtBytes, takeSaveWarnings } from './common.js';
import { exportNetscapeHtml, parseNetscapeHtml } from './bookmarks.js';
import { encryptExport, decryptExport, isEncryptedExport } from './common.js';

// ---------------- 控件工厂（统一分块卡片视觉） ----------------
const optCard = (title, desc, control) => el('div', { class: 'mx-optcard' },
  el('div', {}, el('div', { class: 't' }, title), desc ? el('div', { class: 'd' }, desc) : null),
  el('div', { class: 'c' }, control));

// 分组彩色容器（2026-11-13 用户需求）：一组一个彩色外边框+底色，组名彩色底纹横幅突出显示。
// color：blue（默认）/ green / purple / teal / orange——同一子页相邻组用不同色系便于扫读
const optGroup = (title, color, ...children) => el('section', { class: 'mx-optgroup' + (color && color !== 'blue' ? ' ' + color : '') },
  el('div', { class: 'mx-optgroup-title' }, title),
  el('div', { class: 'mx-optgroup-body' }, ...children));

// UI3（2026-11-13 用户需求）：分组提示语改为组名右侧 ⓘ 图标，悬停显示——
// 不再以 kt-hint 段落占据组内空间。data-tip 供 CSS 工具提示，title 为无障碍兜底。
const setGroupHint = (group, text) => {
  if (!text) return group;
  const title = group.querySelector('.mx-optgroup-title');
  if (title) title.appendChild(el('span', { class: 'mx-hinticon', 'data-tip': text, title: text, tabindex: '0', 'aria-label': t('opts.hintIconTitle') }, 'ⓘ'));
  return group;
};

const mkSelect = (item, settings, onChange) => {
  const sel = el('select', { class: 'mx-select' });
  for (const [value, label] of item.options) {
    // 统一 String 比较：设置值与选项值的类型可能不一致（如 trashAutoPurgeDays 存数字、
    // 选项是字符串），且不能用 || 回落 def——0/false 这类合法值会被默认值顶掉
    const cur = settings[item.key] !== undefined ? settings[item.key] : item.def;
    sel.appendChild(el('option', { value, ...(String(cur) === String(value) ? { selected: '' } : {}) }, label));
  }
  sel.addEventListener('change', async () => {
    if (MOOX_SETTING_KEYS.includes(item.key)) await saveSettings({ [item.key]: sel.value });
    else await storageSet({ [item.key]: sel.value });
    toast(t('common.saved'), 'ok');
    onChange && onChange(sel.value);
  });
  return sel;
};

const mkSeg = (item, settings, onChange) => {
  const seg = el('div', { class: 'mx-seg' });
  for (const [value, label] of item.options) {
    // 与 mkSelect 同规：String 比较 + ?? 回落，避免 0/false 等合法值被 def 顶掉
    const cur = settings[item.key] !== undefined ? settings[item.key] : item.def;
    const b = el('button', { type: 'button', class: (String(cur) === String(value) ? 'on' : '') }, label);
    b.addEventListener('click', async () => {
      seg.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      if (MOOX_SETTING_KEYS.includes(item.key)) await saveSettings({ [item.key]: value });
      else await storageSet({ [item.key]: value });
      toast(t('common.saved'), 'ok');
      onChange && onChange(value);
    });
    seg.appendChild(b);
  }
  return seg;
};

// ---------------- 外观（主题选择 / 显示） ----------------
// v5.2 分组彩色显示：主题（预设卡）与显示（深浅模式）分为两组。
// UI3（2026-11-13）：子页名不再显示；自定义强调色移入「主题」组空白处（预设网格下方）；
// 页面提示语改为「主题」组名右侧 ⓘ 悬停显示。
function buildAppearancePanel(settings) {
  const wrap = el('div', {});

  // 「主题」组：预设主题卡 + 自定义强调色（组内空白处）
  const grid = el('div', { class: 'mx-themegrid' });
  const current = settings.mxTheme || { preset: 'midnight', mode: 'dark', customAccent: '' };
  const syncHeaderThemeBtn = (mode) => {
    const b = document.querySelector('.mx-themebtn');
    if (b) b.textContent = mode === 'dark' ? '🌙' : '☀️';
  };

  const render = () => {
    grid.innerHTML = '';
    for (const [id, p] of Object.entries(THEME_PRESETS)) {
      const isOn = current.preset === id && !current.customAccent;
      const card = el('div', { class: 'mx-themecard' + (isOn ? ' on' : '') });
      const swatch = el('div', { class: 'swatch' },
        el('i', { style: `background:${p.vars['--bg-1st']};flex:2` }),
        el('i', { style: `background:${p.vars['--bg-2nd']}` }),
        el('i', { style: `background:${p.vars['--accent']};flex:0 0 22%` }));
      card.append(swatch, el('div', { class: 'nm' }, t('theme.' + id),
        isOn ? el('span', { class: 'kt-badge' }, t('opts.theme.inUse')) : el('span', { class: 'kt-badge' }, p.mode === 'dark' ? t('opts.theme.dark') : t('opts.theme.light'))));
      card.addEventListener('click', async () => {
        const mx = { preset: id, mode: p.mode, customAccent: '' };
        await saveSettings({ mxTheme: mx });
        applyThemeV2(mx);
        Object.assign(current, mx);
        render();
        syncHeaderThemeBtn(mx.mode);
        toast(t('opts.theme.switched', t('theme.' + id)), 'ok');
      });
      grid.appendChild(card);
    }
  };
  const applyCustom = async ({ mode, accent, save = true }) => {
    const mx = {
      preset: current.preset && THEME_PRESETS[current.preset] ? current.preset : 'midnight',
      mode: mode || (modeSeg.querySelectorAll('button')[1].classList.contains('on') ? 'light' : 'dark'),
      customAccent: accent !== undefined ? accent : (current.customAccent || ''),
    };
    if (save) await saveSettings({ mxTheme: mx });
    applyThemeV2(mx);
    if (!save) return; // 仅预览：不落库、不重绘（P2 主题自定义即时预览）
    Object.assign(current, mx);
    render();
    syncHeaderThemeBtn(mx.mode);
    toast(t('opts.theme.customApplied'), 'ok');
  };
  const modeSeg = el('div', { class: 'mx-seg' },
    el('button', { type: 'button', class: (current.mode !== 'light' ? 'on' : '') }, t('opts.theme.darkBtn')),
    el('button', { type: 'button', class: (current.mode === 'light' ? 'on' : '') }, t('opts.theme.lightBtn')));
  const colorInput = el('input', { type: 'color', value: current.customAccent || '#6b9fff' });
  modeSeg.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => {
    modeSeg.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    applyCustom({ mode: i === 1 ? 'light' : 'dark' });   // 切换深浅即时生效
  }));
  // 拖动取色器即时预览（P2 主题即时性一致：预设卡点击即生效，自定义也应如此）；
  // 松手（change）才落库
  colorInput.addEventListener('input', () => applyCustom({ accent: colorInput.value, save: false }));
  colorInput.addEventListener('change', () => applyCustom({ accent: colorInput.value }));
  // 自定义强调色：主题组内空白处一行（拖动即时预览 + 应用按钮）
  const accentRow = el('div', { class: 'mx-theme-accent' },
    colorInput,
    el('button', { class: 'kt-btn primary', onclick: () => applyCustom({}) }, t('opts.theme.applyCustom')),
    el('span', { class: 'kt-hint' }, t('opts.theme.accentDesc')));
  const themeGroup = optGroup(t('opts.appearance.themeGroup'), 'blue', grid, accentRow);
  setGroupHint(themeGroup, t('opts.appearanceHint'));
  render();

  // 「显示」组：显示模式（深/浅即时生效）
  const displayGroup = optGroup(t('opts.appearance.displayGroup'), 'purple',
    optCard(t('opts.theme.modeTitle'), t('opts.theme.modeDesc'), modeSeg));
  wrap.append(themeGroup, displayGroup);
  return wrap;
}

// ---------------- 系统（原「浏览器与工具栏」） ----------------
function buildSystemPanel(settings) {
  const wrap = el('div', {});
  const grid = (items) => {
    const g = el('div', { class: 'mx-optgrid' });
    for (const it of items) g.append(it);
    return g;
  };
  // 「启动与收纳」：启动行为、图标点击动作、右键菜单、打开 Moox 的窗口定位
  const startGroup = optGroup(t('opts.systemGroup.startup'), 'green', grid([
    optCard(t('opts.startupTitle'), t('opts.startupDesc'),
      mkSelect({ key: 'startupLaunch', def: 'show-lists', options: [['show-lists', t('opts.startup.showLists')], ['none', t('opts.startup.none')]] }, settings)),
    optCard('🖱 ' + t('opt.iconClickTitle'), t('opt.iconClickDesc'),
      mkSelect({ key: 'browserAction', def: 'store-all-tabs', options: [
        ['store-all-tabs', t('opt.action.store-all-tabs')], ['store-highlighted-tabs', t('opt.action.store-highlighted-tabs')], ['show-lists', t('opt.action.show-lists')]] }, settings)),
    optCard(t('opts.ctxTitle'), t('opts.ctxDesc'),
      mkSeg({ key: 'contextMenuEnabled', def: 'on', options: [['on', t('common.on')], ['off', t('common.off')]] }, settings)),
    optCard(t('opts.openMooxTitle'), t('opts.openMooxDesc'),
      mkSelect({ key: 'moveMooxToCurrentWindowOnOpen', def: 'switch', options: [
        ['switch', t('opts.openMoox.switch')], ['move', t('opts.openMoox.move')]] }, settings)),
  ]));
  // 「通用偏好」：界面语言、复制格式、回收站自动清理
  const prefGroup = optGroup(t('opts.systemGroup.prefs'), 'teal', grid([
    optCard('🌐 ' + t('opt.langTitle'), t('opt.langDesc'),
      mkSelect({ key: 'mxLang', def: 'zh', options: [['zh', '中文'], ['en', 'English']] }, settings)),
    optCard(t('opts.copyFmtTitle'), t('opts.copyFmtDesc'),
      mkSelect({ key: 'copyToClipboardFormat', def: 'rich', options: [
        ['rich', t('opts.copy.rich')], ['url', t('opts.copy.url')], ['url-title', t('opts.copy.urlTitle')], ['title-url', t('opts.copy.titleUrl')], ['markdown', t('opts.copy.markdown')]] }, settings)),
    optCard('🗑 ' + t('opts.trashPurgeTitle'), t('opts.trashPurgeHint'),
      mkSelect({ key: 'trashAutoPurgeDays', def: '30', options: [
        ['0', t('common.off')], ['7', t('opts.days', 7)], ['30', t('opts.days', 30)], ['90', t('opts.days', 90)]] }, settings)),
  ]));
  // 「快捷键」：说明 + 编辑入口
  const kbGroup = optGroup(t('opts.kbTitle'), 'orange',
    el('div', { class: 'mx-optcard' },
      el('div', { class: 'd' },
        t('opts.kbIntro'), el('br'),
        el('span', { class: 'mx-shortcut' }, 'Alt+K'), ' ' + t('opts.kb.k') + '　',
        el('span', { class: 'mx-shortcut' }, 'Alt+A'), ' ' + t('opts.kb.a'), el('br'),
        el('span', { class: 'mx-shortcut' }, 'Alt+C'), ' ' + t('opts.kb.c') + '　',
        el('span', { class: 'mx-shortcut' }, 'Alt+W'), ' ' + t('opts.kb.w')),
      el('div', { class: 'c' },
        el('button', { class: 'kt-btn', onclick: () => { try { chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); } catch { toast(t('opts.kb.editHint'), 'info'); } } }, t('opts.kb.edit')))));
  wrap.append(startGroup, prefGroup, kbGroup);
  return wrap;
}

// ---------------- 标签浏览（严格对齐树图 #4；R26 按「标签」/「清单与分组」分组） ----------------
function buildTabsPanel(settings) {
  const wrap = el('div', {});
  const grid = (items) => {
    const g = el('div', { class: 'mx-optgrid' });
    for (const it of items) g.append(it);
    return g;
  };

  // 「标签」：单个标签页的行为与展示
  const tabsGroup = optGroup(t('opts.tabsSection.tabs'), 'blue', grid([
    optCard(t('opts.restoreTitle'), t('opts.restoreDesc'),
      mkSelect({ key: 'restoreRemovel', def: 'default', options: [
        ['default', t('opts.restore.remove')], ['keep', t('opts.restore.keep')], ['archive', t('opts.restore.archive')]] }, settings)),
    optCard(t('opts.openTitle'), t('opts.openDesc'),
      mkSelect({ key: 'switchToOpenedTab', def: 'stay', options: [
        ['stay', t('opts.open.stay')], ['switch', t('opts.open.switch')]] }, settings)),
    optCard(t('opts.dupTitle'), t('opts.dupDesc'),
      mkSelect({ key: 'duplicatedTabs', def: 'reject', options: [
        ['reject', t('opts.dup.reject')], ['allow', t('opts.dup.allow')]] }, settings)),
    optCard(t('opts.titleDupTitle'), t('opts.titleDupDesc'),
      mkSelect({ key: 'updateTitleOnDuplicate', def: 'keep', options: [
        ['keep', t('opts.titleDup.keep')], ['latest', t('opts.titleDup.latest')]] }, settings)),
    optCard(t('opts.pinnedTitle'), t('opts.pinnedDesc'),
      mkSelect({ key: 'pinnedTabs', def: 'ignore', options: [
        ['ignore', t('opts.pinned.ignore')], ['allow', t('opts.pinned.allow')]] }, settings)),
    optCard(t('opts.urlTitle'), t('opts.urlDesc'),
      mkSelect({ key: 'urlDisplay', def: 'none', options: [
        ['none', t('opts.url.none')], ['abbr', t('opts.url.abbr')], ['domain', t('opts.url.domain')], ['full', t('opts.url.full')]] }, settings)),
    optCard(t('opts.faviconTitle'), t('opts.faviconDesc'),
      mkSeg({ key: 'showFavicon', def: 'default', options: [['default', t('common.show')], ['reject', t('common.hide')]] }, settings)),
    optCard(t('opts.hoverBarTitle'), t('opts.hoverBarDesc'),
      mkSeg({ key: 'listHoverBar', def: 'on', options: [['on', t('common.on')], ['off', t('common.off')]] }, settings)),
    optCard(t('opts.webHoverTitle'), t('opts.webHoverDesc'),
      mkSeg({ key: 'webHoverMenu', def: 'off', options: [['off', t('common.off')], ['on', t('common.on')]] }, settings)),
  ]));

  // 「清单与分组」：以清单为单位的行为（还原窗口 / 浏览器标签组 / 标题点击）
  const listsGroup = optGroup(t('opts.tabsSection.lists'), 'green', grid([
    optCard(t('opts.winTitle'), t('opts.winDesc'),
      mkSelect({ key: 'restoreWindow', def: 'smart', options: [
        ['smart', t('opts.win.smart')], ['always-new-window', t('opts.win.new')], ['always-current-window', t('opts.win.cur')]] }, settings)),
    optCard(t('opts.groupsTitle'), t('opts.groupsDesc'),
      mkSelect({ key: 'browserTabGroups', def: 'named-list', options: [
        ['named-list', t('opts.groups.named')], ['always', t('opts.groups.always')], ['reject', t('opts.groups.reject')]] }, settings)),
    optCard(t('opts.titleClickTitle'), t('opts.titleClickDesc'),
      mkSelect({ key: 'groupTitleClickAction', def: 'edit', options: [
        ['edit', t('opts.titleClick.edit')], ['restore', t('opts.titleClick.restore')]] }, settings)),
    optCard(t('opts.treeTitle'), t('opts.treeDesc'),
      mkSeg({ key: 'showTree', def: 'always', options: [['always', t('common.show')], ['reject', t('common.hide')]] }, settings)),
  ]));

  wrap.append(tabsGroup, listsGroup);
  return wrap;
}

// ---------------- 稍后阅读 ----------------
// 集成（Obsidian/Notion 发送）配置迁入本组（P1-3）：用户在稍后读找集成，不在 AI 里找
function buildReadLaterPanel(settings, gate) {
  const wrap = el('div', {});
  const grid = (items) => {
    const g = el('div', { class: 'mx-optgrid' });
    for (const it of items) g.append(it);
    return g;
  };
  // 「阅读与展示」：默认筛选 / 清空确认 / URL 显示
  const readGroup = optGroup(t('opts.rlGroup.reading'), 'blue', grid([
    optCard(t('opts.rlFilterTitle'), t('opts.rlFilterDesc'),
      mkSelect({ key: 'rlDefaultFilter', def: 'all', options: [
        ['all', t('opts.rlFilter.all')], ['unread', t('opts.rlFilter.unread')]] }, settings)),
    optCard(t('opts.rlConfirmTitle'), t('opts.rlConfirmDesc'),
      mkSeg({ key: 'rlConfirmClear', def: 'on', options: [['on', t('opts.rlConfirm.need')], ['off', t('opts.rlConfirm.no')]] }, settings)),
    optCard(t('opts.rlUrlTitle'), t('opts.rlUrlDesc'),
      mkSeg({ key: 'rlShowUrl', def: 'on', options: [['on', t('common.show')], ['off', t('common.hide')]] }, settings)),
  ]));
  // 「AI 助手」：自动总结 / 悬浮助手开关
  const aiGroup = optGroup(t('opts.rlGroup.ai'), 'purple', grid([
    optCard(t('opts.rlAutoAiTitle'), t('opts.rlAutoAiDesc'),
      mkSeg({ key: 'rlAutoSummarize', def: 'off', options: [['off', t('opts.rlAutoAi.off')], ['on', t('opts.rlAutoAi.on')]] }, settings)),
    optCard(t('opts.rlAiTitle'), t('opts.rlAiDesc'),
      mkSeg({ key: 'rlAiAssistant', def: 'on', options: [['off', t('common.off')], ['on', t('common.on')]] }, settings)),
  ]));

  // 「集成」组（高阶功能）：登录远程账号 + 权益位开启才可配置；否则锁定态展示（P0-1 门控）
  const integOn = gate && gate.featOn('integrations');
  const notionToken = el('input', { type: 'password', value: settings.notionToken || '', placeholder: t('opts.notion.tokenPh') });
  const notionDb = el('input', { value: settings.notionDatabase || '', placeholder: t('opts.notion.dbPh') });
  if (!integOn) { notionToken.disabled = true; notionDb.disabled = true; }
  for (const inp of [notionToken, notionDb]) {
    inp.addEventListener('change', async () => {
      await saveSettings({ notionToken: notionToken.value.trim(), notionDatabase: notionDb.value.trim() });
      const w = takeSaveWarnings();
      toast(w.length ? t('opts.secret.dropped') : t('common.saved'), w.length ? 'error' : 'ok');
    });
  }
  const integNote = integOn
    ? t('opts.integr.hint')
    : '🔒 ' + (gate ? gate.lockHint() : '');
  const integGroup = setGroupHint(optGroup(t('opts.integr.title'), 'orange',
    el('div', { class: 'kt-field' }, el('label', {}, t('opts.notion.token')), notionToken),
    el('div', { class: 'kt-field' }, el('label', {}, t('opts.notion.db')), notionDb)), integNote);
  if (!integOn) integGroup.style.opacity = '.6';
  wrap.append(readGroup, aiGroup, integGroup);
  return wrap;
}

// ---------------- 数据管理 ----------------
// UI4（2026-11-13 用户需求）：数据管理拆为「同步与备份」「云」两个子页（侧栏与通用一致）。
//   · 云 = 服务器 + 云服务；同步与备份 = WebDAV 同步 + 导出（本地）+ 导入（本地）。
// Bug1 修复：分组内容必须经 optGroup(...children) 进入 .mx-optgroup-body（有内边距）——
//   此前 服务器/WebDAV/本地导入导出 三组以 group.append() 把字段追加到分组根节点，
//   文字与控件直接贴着彩色边框（用户实测截图）。
// Moox 备份格式硬标记（与 js/sync.js SYNC_FORMAT 同值；导出快照恒带，导入据此校验）
// batch-06 C1：写新标识、读双格式兼容（旧 WebDAV 备份文件仍为 keptab-sync/1）
const SYNC_FORMAT = 'moox-sync/1';
const SYNC_FORMAT_LEGACY = 'keptab-sync/1';

async function buildDataPanel(settings, gate) {
  // ---- 云 · 服务器（01 裁决 #23：「同步服务器」改名「服务器」） ----
  // 账号登录/AI/订阅由此服务器提供；登录前必须可配（自托管指向），http 明文给与 WebDAV 同款警告与二次确认
  // 迭代四：官方云托管（地址 = 默认 MOOX_CLOUD.account）时「打开服务端主页/恢复默认」置灰；
  // placeholder 不再显示后端地址；地址输入保持可编辑（切换自托管的唯一入口）。
  const isOfficial = String(settings.accountServer || '').trim() === MOOX_CLOUD.account;
  const sv = el('input', { value: settings.accountServer, placeholder: t('opts.acct.serverPh'), style: 'flex:1;min-width:16rem' });
  const svWarn = el('div', { class: 'mx-warn hidden' }, t('opts.httpWarn'));
  const checkSvWarn = () => {
    const u = sv.value.trim();
    svWarn.classList.toggle('hidden', !(u.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(u)));
  };
  const saveServer = async () => {
    const v = sv.value.trim();
    if (v === settings.accountServer) return;
    if (v.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(v) &&
        !(await confirmDialog(t('opts.httpConfirm'), { danger: true, okText: t('common.ok') }))) {
      sv.value = settings.accountServer;
      checkSvWarn();
      return;
    }
    settings.accountServer = v;
    await saveSettings({ accountServer: v });
  };
  // input 防抖 300ms 跟随保存（blur 保存与登录读取的竞态，同原实现）
  let svDebounce = 0;
  sv.addEventListener('change', async () => { await saveServer(); toast(t('opts.acct.serverSaved'), 'ok'); });
  sv.addEventListener('input', () => { clearTimeout(svDebounce); svDebounce = setTimeout(() => { saveServer().catch(() => {}); }, 300); checkSvWarn(); });
  checkSvWarn();
  // v4.18.6 按钮组重设计：检测连接 / 打开服务端主页 / 恢复默认地址 三键 + 结果行
  const svStatus = el('span', { class: 'kt-hint', style: 'min-width:0' });
  const svBase = () => String(sv.value || '').trim().replace(/\/$/, '');
  const testBtn = el('button', { class: 'kt-btn', type: 'button' }, t('opts.sv.testConn'));
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true; svStatus.textContent = t('common.syncing'); svStatus.style.color = '';
    const started = performance.now();
    // v2 连通性检测：优先打公开端点 /api/v2/plans（无需登录，02 §4.2）；
    // S1 服务端订阅域未实现（404/501）时回落 /api/v2/health；两探皆失败给最后错误
    let res = null, lastErr = null;
    try { res = await httpFetch(svBase() + '/api/v2/plans', { timeoutMs: 8000 }); } catch (e) { lastErr = e; }
    if (!res || !res.ok) {
      try { res = await httpFetch(svBase() + '/api/v2/health', { timeoutMs: 8000 }); } catch (e) { lastErr = e; }
    }
    const ms = Math.round(performance.now() - started);
    const ok = !!(res && res.ok);
    const detail = ok ? '' : (lastErr ? lastErr.message : 'HTTP ' + (res ? res.status : '?'));
    svStatus.textContent = ok ? t('opts.sv.connOk', ms) : t('opts.sv.connFail', detail);
    svStatus.style.color = ok ? '#30a46c' : '#d93025';
    testBtn.disabled = false;
  });
  // 2026-11-28 用户要求："打开服务端主页"只在测试环境出现。
  // 生产环境**不创建该元素**（不是隐藏/置灰）——元素不存在即无事件绑定，F12 也点不到。
  const homeBtn = MOOX_ENV === 'dev' ? el('button', { class: 'kt-btn', type: 'button',
    title: isOfficial ? t('opts.sv.officialHint') : '',
    ...(isOfficial ? { disabled: '' } : {}) }, t('opts.sv.openHome')) : null;
  if (homeBtn) homeBtn.addEventListener('click', () => {
    const u = svBase();
    if (/^https?:/i.test(u)) chrome.tabs.create({ url: u });
    else toast(t('opts.sv.badUrl'), 'error');
  });
  const defBtn = el('button', { class: 'kt-btn', type: 'button', title: t('opts.sv.restoreDefault'),
    ...(isOfficial ? { disabled: '' } : {}) }, t('opts.sv.restoreDefault'));
  defBtn.addEventListener('click', async () => {
    if (String(MOOX_CLOUD.account).startsWith('http://') &&
        !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(MOOX_CLOUD.account) &&
        !(await confirmDialog(t('opts.httpConfirm'), { danger: true, okText: t('common.ok') }))) return;
    sv.value = MOOX_CLOUD.account;
    settings.accountServer = MOOX_CLOUD.account;
    await saveSettings({ accountServer: MOOX_CLOUD.account });
    checkSvWarn();
    toast(t('opts.acct.serverSaved'), 'ok');
  });
  // 两条说明（01 裁决 #23：账号域与 AI 域分开表述）→ UI3 改组名 ⓘ 悬停显示
  const svGroup = setGroupHint(optGroup(t('opts.syncServerTitle'), 'blue',
    // 输入框带可见标签（v4.18.5 用户反馈找不到"账号服务器"：此前仅占位 URL 无标签）
    el('div', { class: 'kt-field' }, el('label', {}, t('acct.uc.serverLabel')), sv),
    el('div', { class: 'kt-row', style: 'flex-wrap:wrap;align-items:center' }, testBtn, ...(homeBtn ? [homeBtn] : []), defBtn, svStatus),
    svWarn,
    ...(isOfficial ? [el('p', { class: 'kt-hint' }, t('opts.sv.officialHint'))] : [])), t('opts.syncServerHintAcct') + '\n' + t('opts.syncServerHintAi'));

  // ---- 云 · 云服务（已迁入用户中心，此处仅保留跳转入口提示） ----
  // 迭代二 #1：未登录 → 加锁置灰（ⓘ 提示改登录引导）；登录后解锁显示跳转入口。
  const cloudOn = !!(gate && gate.mode === 'remote');
  const cloudGroup = setGroupHint(optGroup(t('opts.dataGroup.cloud'), 'teal',
    el('a', { class: 'kt-btn primary', href: '#/account' }, t('nav.accountCenter'))),
    cloudOn ? t('opts.cloudMovedHint') : '🔒 ' + (gate ? gate.lockHint() : t('rl.gateLogin')));
  if (!cloudOn) cloudGroup.style.opacity = '.6';

  // ---- 同步与备份 · WebDAV 同步 ----
  const f = (label, input) => el('div', { class: 'kt-field' }, el('label', {}, label), input);
  const davUrl = el('input', { value: settings.webdavUrl, placeholder: MOOX_CLOUD.dav });
  const davUser = el('input', { value: settings.webdavUser, placeholder: t('opts.username') });
  const davPass = el('input', { type: 'password', value: settings.webdavPassword, placeholder: t('opts.davPassPh') });
  const davAuto = el('select', { class: 'mx-select', style: 'min-width:0;width:100%' },
    el('option', { value: 'off', ...(settings.webdavAutoSync === 'off' ? { selected: '' } : {}) }, t('opts.autoSyncOff')),
    el('option', { value: 'on', ...(settings.webdavAutoSync === 'on' ? { selected: '' } : {}) }, t('opts.autoSyncOn')));
  const davWarn = el('div', { class: 'mx-warn hidden' }, t('opts.httpWarn'));
  const isPlainHttp = (u) => u.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(u);
  const checkWarn = () => davWarn.classList.toggle('hidden', !isPlainHttp(davUrl.value.trim()));
  davUrl.addEventListener('input', checkWarn);
  checkWarn();
  for (const inp of [davUrl, davUser, davPass, davAuto]) {
    inp.addEventListener('change', async () => {
      // http 明文保存强制确认（审查汇总 NET-3）：此前只有被动警示条，失焦即落盘
      if (isPlainHttp(davUrl.value.trim()) &&
          !(await confirmDialog(t('opts.httpConfirm'), { danger: true, okText: t('common.ok') }))) {
        davUrl.value = settings.webdavUrl; davUser.value = settings.webdavUser;
        davPass.value = settings.webdavPassword; davAuto.value = settings.webdavAutoSync;
        checkWarn();
        return;
      }
      await saveSettings({ webdavUrl: davUrl.value.trim(), webdavUser: davUser.value.trim(), webdavPassword: davPass.value, webdavAutoSync: davAuto.value });
      const w = takeSaveWarnings();
      toast(w.length ? t('opts.secret.dropped') : t('opts.davSaved'), w.length ? 'error' : 'ok');
    });
  }
  const davStatus = el('p', { class: 'kt-hint' },
    settings.lastSyncChannel === 'webdav' && settings.lastSyncTime
      ? t('opts.lastDavSync', fmtTime(settings.lastSyncTime)) : t('opts.neverDavSync'));
  const davBtn = (label, type) => {
    const b = el('button', { class: 'kt-btn', onclick: async () => {
      b.disabled = true; b.textContent = t('common.syncing');
      try { unwrap(await sendMsg(type)); toast(t('common.syncDone'), 'ok'); }
      catch (e) { toast(t('common.syncFail', e.message), 'error'); }
      b.disabled = false; b.textContent = label;
    } }, label);
    return b;
  };
  const davGroup = optGroup(t('opts.davTitle'), 'green',
    f(t('opts.davAddr'), davUrl), davWarn,
    el('div', { class: 'kt-row' }, f(t('opts.username'), davUser), f(t('opts.password'), davPass)),
    f(t('opts.autoSync'), davAuto),
    el('div', { class: 'kt-row' },
      davBtn(t('opts.davBidir'), 'sync.webdav'),
      davBtn(t('opts.davUp'), 'sync.webdav.push'),
      davBtn(t('opts.davDown'), 'sync.webdav.pull')),
    davStatus);

  // ---- 同步与备份 · 导出（本地） / 导入（本地）（UI4 拆分；迭代三重构） ----
  // 导出：范围点选（全部含设置 / 标签数据 / 稍后读数据）→ 导出 json（可加密）/ 导出 html（通用书签，仅标签数据）。
  // 导入：仅接受 Moox 导出文件（json format=moox-sync/1，兼容历史 keptab-sync/1；或 Moox 书签 html），三模式（追加/合并/覆盖）；
  //       选择文件 → 校验 → 预览（文件名/大小/计数）→ 确认导入 才落库；迁移助手为服务端权益门控的占位入口。
  const download = (name, data, type = 'application/json') => {
    const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    const blob = new Blob([text], { type });
    const a = el('a', { href: URL.createObjectURL(blob), download: name });
    document.body.appendChild(a); a.click(); a.remove();
  };
  const dateStr = new Date().toISOString().slice(0, 10);
  let exportScope = 'all';   // all | tabs | rl
  const exportScopeSeg = el('div', { class: 'mx-seg', role: 'group', 'aria-label': t('opts.export.scope') },
    el('button', { type: 'button', class: 'on' }, t('opts.export.scopeAll')),
    el('button', { type: 'button' }, t('opts.export.scopeTabs')),
    el('button', { type: 'button' }, t('opts.export.scopeRl')));
  const exportScopeVals = ['all', 'tabs', 'rl'];
  const htmlBtn = el('button', { class: 'kt-btn', title: t('opts.export.htmlHint'), onclick: async () => {
    const snap = unwrap(await sendMsg('sync.export'));
    download(`moox_bookmarks_${dateStr}.html`,
      exportNetscapeHtml(snap.lists, { rootTitle: 'Moox' }), 'text/html');
    toast(t('common.saved'), 'ok');
  } }, t('opts.exportHtml'));
  exportScopeSeg.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => {
    exportScopeSeg.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    exportScope = exportScopeVals[i];
    htmlBtn.disabled = exportScope === 'rl';   // html 为通用书签格式，仅含标签数据
  }));
  const exportGroup = setGroupHint(optGroup(t('opts.exportGroup'), 'orange',
    el('div', { class: 'kt-field' }, el('label', {}, t('opts.export.scope')), exportScopeSeg),
    el('div', { class: 'kt-row' },
      el('button', { class: 'kt-btn primary', onclick: async () => {
        const snap = unwrap(await sendMsg('sync.export'));
        // 范围裁剪：保持 Moox 快照形状（format 标记恒带），仅收敛数据域
        const scoped = exportScope === 'tabs' ? { format: snap.format, exportedAt: snap.exportedAt, lists: snap.lists || [] }
          : exportScope === 'rl' ? { format: snap.format, exportedAt: snap.exportedAt, readlater: snap.readlater || [] }
          : snap;
        const base = exportScope === 'rl' ? 'moox_readlater_' : exportScope === 'tabs' ? 'moox_tabs_' : 'moox_backup_';
        const name = base + dateStr + '.json';
        const vals = await promptDialog(t('opts.encPromptTitle'),
          [{ label: t('opts.encPrompt'), type: 'password' }], { okText: t('opts.exportAll') });
        if (!vals) return;
        if (vals[0]) {
          download(name, await encryptExport(scoped, vals[0]));
          toast(t('opts.encOk'), 'ok');
        } else {
          download(name, scoped);
        }
      } }, t('opts.exportAll')),
      htmlBtn)), t('opts.localHint'));
  exportGroup.querySelector('.mx-optgroup-title').appendChild(el('span', { class: 'zone-tag' }, t('opts.localTag')));

  // 导入模式（追加 / 合并 / 覆盖；默认合并 = 原行为）
  let importMode = 'merge';
  const importModeSeg = el('div', { class: 'mx-seg', role: 'group', 'aria-label': t('opts.import.mode') },
    el('button', { type: 'button', title: t('opts.import.appendHint') }, t('opts.import.append')),
    el('button', { type: 'button', class: 'on', title: t('opts.import.mergeHint') }, t('opts.import.merge')),
    el('button', { type: 'button', title: t('opts.import.overwriteHint') }, t('opts.import.overwrite')));
  const importModeVals = ['append', 'merge', 'overwrite'];
  const importModeHints = [t('opts.import.appendHint'), t('opts.import.mergeHint'), t('opts.import.overwriteHint')];
  const importModeHint = el('p', { class: 'kt-hint' }, t('opts.import.mergeHint'));
  importModeSeg.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => {
    importModeSeg.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    importMode = importModeVals[i];
    importModeHint.textContent = importModeHints[i];
  }));
  const importErr = el('p', { class: 'kt-msg error', style: 'display:none;margin-top:.8rem' });
  const showImportError = (msg) => { importErr.textContent = msg; importErr.style.display = ''; previewBox.style.display = 'none'; };
  const clearImportError = () => { importErr.textContent = ''; importErr.style.display = 'none'; };

  const fileImport = el('input', { type: 'file', accept: '.json,.html,.htm', style: 'display:none', id: 'mx-rl-fileimport' });
  const previewBox = el('div', { class: 'mx-zone', style: 'display:none;margin-top:1.2rem', id: 'mx-rl-preview' });

  // 覆盖导入的设置回填：跳过打码值（***）、打码结构、墓碑键与服务地址类键（凭据无法从打码值还原，
  // 服务地址沿用本机——与同步合并「服务地址禁被远端覆盖」同一安全口径）
  const applyImportedSettings = async (st) => {
    if (!st || typeof st !== 'object') return 0;
    const SKIP_KEYS = new Set(['aiProviderList', 'aiMcpServers', 'mxListTombstones', 'mxRlTombstones',
      'accountServer', 'aiBaseUrl', 'webdavUrl', 'webdavPath', 'updatedAt',
      'webdavUser', 'aiProviderActive', 'settingsKeyAt', 'credTombstones',
      'lastSyncTime', 'lastSyncChannel', 'lastSyncVersion', '_undecrypted']);
    const patch = {};
    for (const [k, v] of Object.entries(st)) {
      if (SKIP_KEYS.has(k) || v === '***') continue;
      patch[k] = v;
    }
    const n = Object.keys(patch).length;
    if (n) await saveSettings(patch);
    return n;
  };

  // 按模式执行导入（预览「确认导入」后调用）。A-110/A-111：列表与稍后读写入统一经 SW 原子服务，
  // 不在页面上下文直接操作 IDB 或清空墓碑 map；readlater 参数已是预览阶段经 SW 同一清洗函数清洗后的条目。
  const doImport = async (domains, safeLists, cleanReadlater, fileSettings) => {
    try {
      if (importMode === 'append') {
        const r = domains.lists
          ? unwrap(await sendMsg('lists.import', { mode: 'append', lists: safeLists, domainLists: true }, { timeout: 90000 })) : { added: 0 };
        const n = (r && r.added) || 0;
        let rl = 0;
        if (cleanReadlater.length) {
          const reId = cleanReadlater.map((x) => Object.assign({}, x, { id: uid() }));
          const rr = unwrap(await sendMsg('readlater.importMerge', { items: reId }, { timeout: 90000 }));
          rl = (rr && rr.merged) || 0;
        }
        toast(t('opts.import.appendDone', String(n), String(rl)), 'ok');
      } else if (importMode === 'overwrite') {
        // 覆盖确认：既有确认文案之外提示云端传播语义见下方 overwriteHint；墓碑不会清空而是补写删除墓碑
        if (!(await confirmDialog(t('opts.import.overwriteConfirm') + ' ' + t('opts.import.overwriteHint'), { danger: true, okText: t('opts.import.overwrite') }))) return;
        let n = 0, rl = 0;
        if (domains.lists) {
          const r = unwrap(await sendMsg('lists.import', { mode: 'overwrite', lists: safeLists, domainLists: true }, { timeout: 90000 }));
          n = (r && r.count) || 0;
        }
        if (domains.rl) {
          const r = unwrap(await sendMsg('readlater.replaceAll', { items: cleanReadlater }, { timeout: 90000 }));
          rl = (r && r.count) || 0;
        }
        if (domains.settings) await applyImportedSettings(fileSettings);
        toast(t('opts.import.overwriteDone', String(domains.lists ? n : '—'), String(domains.rl ? rl : '—')), 'ok');
      } else {
        // 合并（默认）：列表与稍后读均在 SW 锁内按 listVer/updatedAt LWW 合并
        let updated = 0, skippedOlder = 0;
        if (domains.lists && safeLists.length) {
          const r = unwrap(await sendMsg('lists.import', { mode: 'merge', lists: safeLists, domainLists: true }, { timeout: 90000 }));
          updated = (r && r.count) || 0;
          skippedOlder = (r && r.skippedOlder) || 0;
        }
        let rlMerged = 0;
        if (cleanReadlater.length) {
          const r = unwrap(await sendMsg('readlater.importMerge', { items: cleanReadlater }, { timeout: 90000 }));
          rlMerged = (r && r.merged) || 0;
        }
        toast(t('opts.importOk', updated, cleanReadlater.length ? t('opts.importRlSuffix', rlMerged) : '') +
          (skippedOlder ? t('opts.importSkippedOlder', skippedOlder) : ''), 'ok');
      }
      previewBox.style.display = 'none';
      // 导入后广播打开中的页面刷新 + 进入 30s 去抖自动同步（SW 内已触发，sendMsg 广播做跨页兜底）
      sendMsg('data.notifyChanged', { what: 'lists' }).catch(() => {});
      sendMsg('data.notifyChanged', { what: 'readlater' }).catch(() => {});
      sendMsg('sync.scheduleAuto').catch(() => {});
    } catch (e) { toast(t('opts.importFail', e.message), 'error'); }
  };

  fileImport.addEventListener('change', async () => {
    const file = fileImport.files[0];
    if (!file) return;
    clearImportError();
    previewBox.style.display = 'none';
    const text = await file.text();
    fileImport.value = ''; // 同名文件二次选择不触发 change（程序审查 P1-2）：读完立即复位
    let lists = [], readlater = [], fileHasSettings = false, data = null;
    // ---- Moox 格式校验（迭代三）：仅接受 Moox 导出文件，否则报「非 Moox 格式」 ----
    const isHtml = /\.html?$/i.test(file.name) || /^\s*<(!doctype|html)/i.test(text);
    if (isHtml) {
      // Moox 导出的书签 html：Netscape 头 + Moox 标记（rootTitle 'Moox'）
      if (!/<!DOCTYPE NETSCAPE-Bookmark/i.test(text) || !/moox/i.test(text)) {
        showImportError(t('opts.import.badFormat')); toast(t('opts.import.badFormat'), 'error'); return;
      }
      lists = parseNetscapeHtml(text, t('opts.bookmarkFolder'));
    } else {
      if (isEncryptedExport(text)) {
        const vals = await promptDialog(t('opts.encImportPrompt'),
          [{ label: t('opts.password'), type: 'password' }], { okText: t('common.ok') });
        if (!vals) return;
        try { data = await decryptExport(text, vals[0]); }
        catch { toast(t('opts.encFail'), 'error'); return; }
      } else {
        try { data = JSON.parse(text); }
        catch { showImportError(t('opts.import.badFormat')); toast(t('opts.import.badFormat'), 'error'); return; }
      }
      // Moox 备份硬标记：format === moox-sync/1（兼容历史 keptab-sync/1；裸数组/外部工具 json 一律拒绝）
      if (!data || typeof data !== 'object' || Array.isArray(data) || (data.format !== SYNC_FORMAT && data.format !== SYNC_FORMAT_LEGACY)) {
        showImportError(t('opts.import.badFormat')); toast(t('opts.import.badFormat'), 'error'); return;
      }
      lists = Array.isArray(data.lists) ? data.lists : [];
      readlater = Array.isArray(data.readlater) ? data.readlater : [];
      fileHasSettings = !!data.settings && typeof data.settings === 'object';
    }
    // 域存在性按「文件是否携带该域」判定（覆盖模式只覆盖文件携带的域；空数组也算携带）
    const domains = { lists: isHtml ? true : !!(data && Array.isArray(data.lists)),
      rl: isHtml ? false : !!(data && Array.isArray(data.readlater)), settings: fileHasSettings };
    const validLists = lists.filter((x) => x && (x._id !== undefined) && Array.isArray(x.tabs));
    if (!validLists.length && !readlater.length) {
      const msg = t('opts.importNoData');
      showImportError(msg); toast(msg, 'error');
      return;
    }
    // 轻校验：剔除 URL 非法的标签、把清单 _id 归一为数字（数字 _id 是删除/还原/同步的硬约束）
    let droppedTabs = 0, idFixed = 0;
    const safeLists = validLists.map((l) => {
      const rawTabs = Array.isArray(l.tabs) ? l.tabs : [];
      const tabs = rawTabs.filter((tb) => tb && typeof tb.url === 'string' && /^https?:/i.test(tb.url));
      droppedTabs += rawTabs.length - tabs.length;
      let id = l._id;
      if (typeof id !== 'number') {
        const fixed = normalizeListId(id);  // 数字字符串保 id 稳定；其余分配新数字 id（同毫秒不碰撞）
        if (String(fixed) !== String(id).trim()) idFixed++;
        id = fixed;
      }
      return Object.assign({}, l, { _id: id, tabs, urls: tabs.map((tb) => tb.url) });
    });
    // A-111：预览即调用 SW 同一清洗函数，预览展示的条目与确认导入提交的条目完全一致；
    // 非法协议（javascript:/data: 等）与畸形字段在预览计数中扣除并提示已剔除数量。
    let cleanRl = readlater, rlSkipped = 0;
    if (readlater.length) {
      try {
        const pr = unwrap(await sendMsg('readlater.previewImport', { items: readlater }));
        if (pr && Array.isArray(pr.items)) { cleanRl = pr.items; rlSkipped = pr.skipped || 0; }
      } catch { /* 预览清洗 RPC 失败时确认阶段 SW 仍会再次强清洗 */ }
    }
    // 预览：文件名 + 大小 + Moox 标记 + 导入模式 + 计数 + 样例；「确认导入」才落库
    previewBox.innerHTML = '';
    previewBox.append(
      el('h4', { style: 'margin:0 0 .8rem;font-size:1.5rem' }, t('opts.importPreview', file.name)),
      el('p', { class: 'kt-hint' },
        t('opts.import.okBadge') + ' · ' + t('opts.import.size', fmtBytes(file.size)) +
        ' · ' + t('opts.import.mode') + ': ' + t('opts.import.' + importMode)),
      el('p', { class: 'kt-hint' },
        t('opts.importSummary', safeLists.length, safeLists.reduce((n, l) => n + (l.tabs || []).length, 0)) +
        (cleanRl.length ? t('opts.importRl', cleanRl.length) : '') +
        (fileHasSettings ? t('opts.importSettings') : '') +
        (droppedTabs ? t('opts.importDroppedTabs', droppedTabs) : '') +
        (rlSkipped ? t('opts.importDroppedTabs', rlSkipped) : '') +
        (idFixed ? t('opts.importIdFixed', idFixed) : '') +
        (importMode === 'merge' ? t('opts.importMergeNote') : '') +
        (importMode === 'overwrite' ? t('opts.import.overwriteHint') : '')),
      el('ul', { style: 'margin:.6rem 0 1rem' },
        safeLists.slice(0, 3).map((l) => el('li', { class: 'kt-hint' },
          t('opts.importListItem', l.title || t('common.unnamedParen'), (l.tabs || []).length)))),
      el('div', { class: 'kt-row' },
        el('button', { class: 'kt-btn primary', onclick: () => doImport(domains, safeLists, cleanRl, fileHasSettings ? (data && data.settings || null) : null) }, t('opts.confirmImport')),
        el('button', { class: 'kt-btn', onclick: () => { previewBox.style.display = 'none'; } }, t('common.cancel'))));
    previewBox.style.display = '';
  });
  // main() 会因登录/登出重入：先移除上一轮的隐藏节点，避免 DOM 累积
  // （previewBox 内嵌导入组正文；fileImport 隐藏输入仍挂 body 供 click()）
  document.getElementById('mx-rl-fileimport')?.remove();
  document.getElementById('mx-rl-preview')?.remove();
  document.body.appendChild(fileImport);
  const importGroup = setGroupHint(optGroup(t('opts.importGroup'), 'purple',
    el('div', { class: 'kt-field' }, el('label', {}, t('opts.import.mode')), importModeSeg, importModeHint),
    el('div', { class: 'kt-row' },
      el('button', { class: 'kt-btn', onclick: () => { clearImportError(); fileImport.click(); } }, t('opts.importFile')),
      importErr),
    previewBox), t('opts.privacy'));
  importGroup.querySelector('.mx-optgroup-title').appendChild(el('span', { class: 'zone-tag' }, t('opts.localTag')));

  // ---- 迁移助手（迭代三占位）：服务端权益门控——常态锁定置灰，登录 + Pro（features.migration）后可用 ----
  const migrateOn = !!(gate && gate.featOn('migration'));
  const migrateBtn = el('button', { class: 'kt-btn' + (migrateOn ? '' : ' locked'), type: 'button' },
    migrateOn ? t('opts.migrate.title') : '🔒 ' + t('opts.migrate.title'));
  migrateBtn.addEventListener('click', () => {
    if (!migrateOn) { toast(t('opts.migrate.locked'), 'info'); return; }
    // 占位实现（迁移适配器待定案）：提示 + 说明；跨扩展 IndexedDB 隔离不可直读，走文件适配器
    confirmDialog(t('opts.migrate.placeholder'), { title: t('opts.migrate.title'), okText: t('common.ok') });
  });
  importGroup.querySelector('.mx-optgroup-body').appendChild(el('div', { class: 'mx-subsection' },
    el('div', { class: 'kt-row', style: 'align-items:center' },
      migrateBtn,
      el('span', { class: 'kt-hint' }, migrateOn ? t('opts.migrate.hint') : t('opts.migrate.locked')))));

  // ---- 同步与备份 · 阅读缓存（阶段 C）：本地全文缓存用量展示 + 一键清除 ----
  // Stow 模式（调研结论）：缓存 size-capped 且 clearable——可见（用量）+ 可清（用户掌控）。
  // 预算 24MB LRU 自动管理（js/rl-cache.js），此处只做展示与手动清空。
  const cacheSizeEl = el('span', { class: 'kt-hint' }, '');
  const refreshCacheStats = async () => {
    try {
      const st = unwrap(await sendMsg('rl.cacheStats'));
      const mb = (st.bytes / (1024 * 1024)).toFixed(1);
      cacheSizeEl.textContent = t('opts.rlCache.usage', String(st.count), mb);
    } catch { cacheSizeEl.textContent = ''; }
  };
  const cacheGroup = optGroup(t('opts.rlCache.title'), 'orange',
    el('div', { class: 'kt-row', style: 'align-items:center' },
      el('button', { class: 'kt-btn', type: 'button', onclick: async () => {
        try {
          await sendMsg('rl.cacheClear');
          await refreshCacheStats();
          toast(t('opts.rlCache.cleared'), 'ok');
        } catch (e) { toast(t('common.opFailed', e.message), 'error'); }
      } }, t('opts.rlCache.clear')),
      cacheSizeEl));
  cacheGroup.querySelector('.mx-optgroup-title').appendChild(el('span', { class: 'zone-tag' }, t('opts.localTag')));
  setGroupHint(cacheGroup, t('opts.rlCache.hint'));
  await refreshCacheStats();

  // ---- 组装为「同步与备份」「云」两个子页（侧栏结构与通用一致，UI4） ----
  return buildSubNav([
    ['sync', t('opts.dataSub.sync'), () => el('div', {}, davGroup, exportGroup, importGroup, cacheGroup)],
    ['cloud', t('opts.dataSub.cloud'), () => {
      // 生产环境默认隐藏服务器地址（官方云托管，普通用户无需关心）；dev/测试默认显示。
      // 需要自托管的用户点「显示服务器设置」展开，选择不会被记住（避免误以为是常规选项）。
      if (MOOX_ENV !== 'production') return el('div', {}, svGroup, cloudGroup);
      const box = el('div', {});
      const reveal = el('button', { class: 'kt-btn', type: 'button' }, t('opts.sv.advanced'));
      const body = el('div', { class: 'hidden' }, svGroup);
      reveal.addEventListener('click', () => {
        const hidden = body.classList.toggle('hidden');
        reveal.textContent = hidden ? t('opts.sv.advanced') : t('opts.sv.advancedHide');
      });
      box.append(reveal, body, cloudGroup);
      return box;
    }],
  ], 'mxOptsDataGroup');
}

// 云端历史版本列表 / 缺失清单恢复已随「云服务」迁入用户中心（js/account.js，2026-11-09）

// ---------------- 页面组装 ----------------
// 高阶功能门控上下文（P0-1）：登录远程账号 + 权益位才可用；供「稍后阅读→集成」等分区判定
async function loadGate() {
  let mode = 'none', ent = null;
  try { const s = unwrap(await sendMsg('auth.session')); if (s) mode = s.mode || 'none'; } catch { /* 未登录 */ }
  if (mode === 'remote') {
    try { ent = (unwrap(await sendMsg('auth.usage')).subscription) || null; } catch { /* 拉取失败按无权益 */ }
  }
  return {
    mode,
    featOn: (k) => mode === 'remote' && (!ent || !ent.features || ent.features[k] !== false),
    lockHint: () => (mode === 'remote' ? t('rl.gateUpgrade') : t('rl.gateLogin')),
  };
}

async function main() {
  // A-11：骨架先行——getSettings / loadGate / 订阅查询都可能慢，先给出可见结构再填充。
  const rootEl = document.getElementById('root');
  document.title = t('title.options');
  const earlyHeader = renderHeader('settings', () => main().then(() => {}));
  const skel = el('main', { class: 'kt-main mx-skel-main' },
    el('div', { class: 'mx-skel-card' }), el('div', { class: 'mx-skel-card' }), el('div', { class: 'mx-skel-card' }));
  rootEl.innerHTML = '';
  rootEl.append(earlyHeader, skel);

  const settings = await getSettings();
  const header = renderHeader('settings', () => main().then(() => {}));
  const gate = await loadGate();

  // v4.18 设置页瘦身（需求 §二）：AI 助手 tab 删除（配置已服务端化，Prompt/技能/MCP 管理
  // 迁 AI 助手页参数面板）；账号 tab 删除（账号管理在用户中心，服务器地址配置迁数据管理 tab）
  const tabs = tabsWidget([
    { id: 'general', label: t('opts.tab.general') },
    { id: 'data', label: t('opts.tab.data') },
  ]);
  // UI4：数据管理子页深链 #/options?tab=data&group=sync|cloud（账号页「同步设置」等入口可用）
  const wantGroup = (location.hash.split('?')[1] || '').match(/group=(sync|cloud)/);
  if (wantGroup) { try { sessionStorage.setItem('mxOptsDataGroup', wantGroup[1]); } catch { /* 忽略 */ } }
  tabs.querySelector('[data-panel=general]').appendChild(buildGeneral(settings, gate));
  tabs.querySelector('[data-panel=data]').appendChild(await buildDataPanel(settings, gate));

  const root = document.getElementById('root');
  root.innerHTML = '';
  root.append(header,
    el('main', { class: 'kt-main' }, tabs),
    el('footer', { class: 'kt-footer' },
      el('div', { class: 'inner' },
        el('div', {}, t('footer.home', new Date().getFullYear())),
        // 版本号 + 反馈渠道（P1-10）：链接取 manifest.homepage_url，发布替换真实域名后自动跟随
        el('div', { class: 'kt-hint' }, t('footer.about',
          chrome.runtime.getManifest().version, chrome.runtime.getManifest().homepage_url || '')))));
  // 深链初始 tab：v4.18 起仅 general|data；旧 ai/account 深链重定向到就近分区。
  // 语言切换 reload（toggleLang → location.reload）会走这里——用 sessionStorage 恢复上次停留的 tab
  const wantTab = (location.hash.split('?')[1] || '').match(/tab=(general|ai|account|data)/);
  const savedTab = sessionStorage.getItem('mxOptsTab');
  const tabId = wantTab ? (wantTab[1] === 'ai' ? 'data' : wantTab[1] === 'account' ? 'general' : wantTab[1])
    : (savedTab === 'data' ? 'data' : 'general');
  tabs.activate(tabId);
  // 语言切换 reload 后恢复 tab：每次激活 tab 时记住
  tabs.querySelectorAll('.kt-tab').forEach((b) => b.addEventListener('click', () => {
    try { sessionStorage.setItem('mxOptsTab', b.dataset.tab || ''); } catch { /* 忽略 */ }
  }));

  await applyThemeV2(settings.mxTheme);
  // 服务端实时同步通知（B5）：远程账号 + 自动同步开启时在线，云端变化秒级拉取跟随
  watchRemoteSync();
}

// 子页侧栏导航（UI4：通用 / 数据管理共用同一结构）：defs = [[id, label, factory]]；
// memKey = sessionStorage 记忆键（语言切换 reload 后恢复停留位置）
function buildSubNav(defs, memKey) {
  const content = el('div', { class: 'content' });
  const aside = el('aside', {});
  const container = el('div', { class: 'mx-settings' }, aside, content);
  let first = true;
  for (const [gid, label, factory] of defs) {
    const panel = factory();
    const a = el('a', { class: 'item' }, label);
    a.addEventListener('click', () => {
      aside.querySelectorAll('a.item').forEach((x) => x.classList.remove('active'));
      a.classList.add('active');
      content.innerHTML = '';
      content.appendChild(panel);
      try { sessionStorage.setItem(memKey, gid); } catch { /* 忽略 */ }
    });
    if (first) { a.classList.add('active'); content.appendChild(panel); first = false; }
    // 语言切换 reload 后恢复分组：读 sessionStorage
    const savedGrp = sessionStorage.getItem(memKey);
    if (savedGrp && gid === savedGrp && !first) { a.click(); }
    aside.append(a);
  }
  return container;
}

function buildGeneral(settings, gate) {
  return buildSubNav([
    ['appearance', t('opts.group.appearance'), () => buildAppearancePanel(settings)],
    ['system', t('opts.group.system'), () => buildSystemPanel(settings)],
    ['tabs', t('opts.group.tabs'), () => buildTabsPanel(settings)],
    ['readlater', t('opts.group.readlater'), () => buildReadLaterPanel(settings, gate)],
  ], 'mxOptsGroup');
}

// 自启动已移除（B26 SPA）：由 js/app.js 路由统一 import + 调用 main() 并兜底错误

export { main };   // B26 SPA：由 js/app.js 路由调用
