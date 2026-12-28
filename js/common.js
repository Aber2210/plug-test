// Moox 公共模块：存储、IndexedDB、消息、加密（含静态数据加密）、通用工具
// 依赖 chrome.* API（在测试环境由 test/chrome-mock.js 提供）
// v5：全部云端 URL 切 /api/v2 前缀（契约见 server/CONTRACT.md）；账号会话读取
// 共用叶子模块 client-core/session-store.js 的 createSessionGetter（P-117 破环：
// 本模块不再 import ./auth.js，依赖方向严格为 auth.js → common.js → session-store.js）。
import { createSessionGetter } from '../client-core/session-store.js';
import { MSG_TIMEOUTS, msgTimeoutForType, isRetryableReadMsgType, isOrderMsgType, newClientRequestId } from '../client-core/timeouts.js';
// ---------- client-core（Phase 2 抽取，2026-11-11）：平台无关内核，本模块注入 chrome 侧状态 ----------
// 详见 client-core/ 文件头；此处 re-export 保持既有消费方（页面/SW/auth/sync）零改动。
import { errMsg as _ccErrMsg, httpErr as _ccHttpErr, ERR_STRINGS as _ccErrStrings, setErrLang } from '../client-core/err.js';
import { now as _ccNow, uid as _ccUid, nextListId as _ccNextListId, normalizeListId as _ccNormalizeListId, fmtBytes as _ccFmtBytes, b64 as _ccB64 } from '../client-core/util.js';
import { httpFetch as _ccHttpFetch } from '../client-core/http.js';
// B-01：IndexedDB 版本唯一真源（与 SW 的 js/sw/idb-lib.js 同源，避免三处各写一个 1）
import { DB_VERSION as IDB_VERSION } from './sw/idb-lib.js';
import { planErrorFromRes as _ccPlanErrorFromRes } from '../client-core/plan-error.js';
import { aiChatStream as _ccAiChatStream } from '../client-core/ai-stream.js';
import { ENC_EXPORT_PREFIX as _ccEncPrefix, isEncryptedExport as _ccIsEncryptedExport, encryptExport as _ccEncryptExport, decryptExport as _ccDecryptExport, randomSalt as _ccRandomSalt, hashPassword as _ccHashPassword } from '../client-core/export-crypto.js';
export { errMsg, httpErr, ERR_STRINGS, setErrLang } from '../client-core/err.js';
export { now, uid, nextListId, normalizeListId, fmtBytes, b64 } from '../client-core/util.js';
export { httpFetch } from '../client-core/http.js';
export { planErrorFromRes } from '../client-core/plan-error.js';
export { aiChatStream } from '../client-core/ai-stream.js';
export { ENC_EXPORT_PREFIX, isEncryptedExport, encryptExport, decryptExport, randomSalt, hashPassword } from '../client-core/export-crypto.js';
const errMsg = _ccErrMsg; const httpErr = _ccHttpErr; const now = _ccNow; const uid = _ccUid;
const nextListId = _ccNextListId; const normalizeListId = _ccNormalizeListId; const fmtBytes = _ccFmtBytes;
const b64 = _ccB64; const httpFetch = _ccHttpFetch; const planErrorFromRes = _ccPlanErrorFromRes;
import { migrateFromKeptab } from './legacy-migrate.js';   // batch-06 C1：旧 keptab 三库一次性复制迁移

// batch-06 C1：迁移单飞包装——失败放行（dbgWarn 留痕；旧库数据完好可回滚救），
// 标记未写则下次入口重试。
let _migrateOnce = null;
async function ensureMigrated() {
  if (_migrateOnce) return _migrateOnce;
  _migrateOnce = (async () => {
    try { return await migrateFromKeptab(); }
    catch (e) { console.warn('[moox:migrate] keptab→moox 迁移失败，放行新库（旧库数据保留，可回滚救）', e?.message ?? e); return null; }
  })();
  try { return await _migrateOnce; } finally { _migrateOnce = null; }
}
const aiChatStream = _ccAiChatStream; const ENC_EXPORT_PREFIX = _ccEncPrefix; const isEncryptedExport = _ccIsEncryptedExport;
const encryptExport = _ccEncryptExport; const decryptExport = _ccDecryptExport; const randomSalt = _ccRandomSalt; const hashPassword = _ccHashPassword;

export const MOOX_DB = 'moox';                 // batch-06 C1：原 keptab（已迁移，见 legacy-migrate.js）
export const KEPTAB_STORE = 'lists';           // store 名保留（迁移复制按 store 对齐）

// ---------- 通用 ----------
// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// 取词统一走 js/i18n.js 的字典版 t()（此前这里还有一个基于 chrome.i18n 的同名 t()，
// 签名不同、全库零引用，已于 2026-09 复审删除，防止误用）

// ---------- 静态数据加密（AES-GCM，密钥为 IDB 内不可导出 CryptoKey） ----------
// 敏感字段（WebDAV 密码 / AI Key / 会话令牌）落盘前加密，格式 "enc:v1:<ivB64>.<ctB64>"。
// WebCrypto 不可用时优雅降级为明文（保持功能可用）。
const SECRET_PREFIX = 'enc:v1:';
const MOOX_SECRETS_DB = 'moox-secrets';         // batch-06 C1：原 keptab-secrets
let _secretKeyPromise = null;   // A-119：缓存初始化 Promise（并发共享同一 Promise，失败清空允许重试）

const _readStoredMainKey = (db) => new Promise((res) => {
  let tx;
  try { tx = db.transaction('keys', 'readonly'); } catch { res(null); return; }
  const g = tx.objectStore('keys').get('main');
  g.onsuccess = () => res(g.result || null);
  g.onerror = () => res(null);
});

async function _initSecretKey() {
  if (!crypto.subtle || !indexedDB) return null;
  // 注意：IndexedDB 事件回调里不能跨 await 再用同一事务（事务会自动提交）。
  // A-119：先只读快路径读已有密钥；缺钥时在事务外生成候选 CryptoKey，再用单个 readwrite 事务
  // objectStore.add（keyPath 为 id，主键 'main' 已存在时抛 ConstraintError 而不覆盖）原子写入。
  // 后写者捕获 ConstraintError 后新开 readonly 事务读回胜出者密钥——跨上下文/跨页面也只会有一个主密钥。
  await ensureMigrated();   // batch-06 C1
  let db = null;
  try {
    db = await openIdbRepairing(MOOX_SECRETS_DB, 1, ['keys'], (d) => {
      if (!d.objectStoreNames.contains('keys')) d.createObjectStore('keys', { keyPath: 'id' });
    });
    const stored = await _readStoredMainKey(db);
    if (stored && stored.key) return stored.key;

    const candidate = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

    const added = await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      let tx;
      try { tx = db.transaction('keys', 'readwrite'); } catch { finish(false); return; }
      let reqOk = false, constraintHit = false;
      try {
        const req = tx.objectStore('keys').add({ id: 'main', key: candidate });
        req.onsuccess = () => { reqOk = true; };
        req.onerror = (ev) => {
          if (req.error && req.error.name === 'ConstraintError') {
            // 其他上下文已先写入：阻止本次事务整体 abort，正常读完 tx 后去取 winner
            constraintHit = true;
            try { ev.preventDefault(); ev.stopPropagation(); } catch { /* 忽略 */ }
          }
        };
      } catch { finish(false); return; }
      tx.oncomplete = () => finish(reqOk && !constraintHit);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    });
    if (added) return candidate;
    const winner = await _readStoredMainKey(db);
    return (winner && winner.key) || null;
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* 已关闭 */ }
  }
}

async function getSecretKey() {
  if (!_secretKeyPromise) {
    _secretKeyPromise = _initSecretKey().then((key) => {
      if (!key) _secretKeyPromise = null;   // 失败不缓存：下次调用可重试
      return key;
    }, (e) => { _secretKeyPromise = null; throw e; });
  }
  return _secretKeyPromise;
}

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）
export async function encryptSecret(plain) {
  if (plain == null || plain === '' || String(plain).startsWith(SECRET_PREFIX)) return plain;
  // batch-07 F-08：密钥不可用时旧实现 `return plain` 静默把凭据以明文落盘。
  // 现在抛出 secret_key_unavailable，由 encryptSettingsSecrets 回落"保留旧信封"。
  const key = await getSecretKey();
  if (!key) {
    const e = new Error('secret_key_unavailable');
    e.code = 'secret_key_unavailable';
    throw e;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(String(plain)));
  return SECRET_PREFIX + b64.enc(iv.buffer) + '.' + b64.enc(ct);
}

/** 解密结果三态：{ok:true,value} / {ok:false}。
 *  batch-07 F-04：失败不能再被当成"值就是空串"——旧实现返回 ''，getSettings 把它当真实值，
 *  下一次 saveSettings 整包回写就把 enc:v1 信封覆盖成空串（密文凭据永久灭失）。
 *  现在保留"失败"这个事实，由 getSettings 记入 _undecrypted、由 saveSettings 回填原密文。 */
async function decryptSecretStrict(val) {
  if (val == null || val === '' || !String(val).startsWith(SECRET_PREFIX)) return { ok: true, value: val };
  try {
    const key = await getSecretKey();
    if (!key) return { ok: false };
    const [ivB64, ctB64] = String(val).slice(SECRET_PREFIX.length).split('.');
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64.dec(ivB64) }, key, b64.dec(ctB64));
    return { ok: true, value: new TextDecoder().decode(plain) };
  } catch (e) {
    // 留痕但不再返回"空值即真相"：调用方据 ok=false 决定保留原密文
    console.warn('[mx] 密文解密失败，字段保留原密文（请到设置页重新填写）：', e && e.message);
    return { ok: false };
  }
}

export async function decryptSecret(val) {
  const r = await decryptSecretStrict(val);
  return r.ok ? r.value : '';
}

export const isSecretEnvelope = (v) => typeof v === 'string' && v.startsWith(SECRET_PREFIX);

// ---------- storage ----------
export const storageGet = async (keys = null, area = 'local') =>
  chrome.storage[area].get(keys);
export const storageSet = async (obj, area = 'local') =>
  chrome.storage[area].set(obj);
export const storageRemove = async (keys, area = 'local') =>
  chrome.storage[area].remove(keys);

// ---------- 写入串行化（读-改-写竞态防护，审查汇总 P1-4） ----------
// chrome.storage 无事务：两个并发的 get→mutate→set 会互相覆盖（后写者整包覆盖前写者，
// 审查汇总 D3：自动总结整表写回曾可覆盖用户新增条目）。模块级 Promise 队列把关键
// mutation 串行化。注意：仅在同一 JS 上下文内有效（SW 与各页面各自一份实例）。
let _rlQueue = Promise.resolve();
export const withRlLock = (fn) => {
  const p = _rlQueue.then(fn, fn);
  _rlQueue = p.catch(() => {});
  return p;
};
let _settingsQueue = Promise.resolve();
const withLocalSettingsLock = (fn) => {
  const p = _settingsQueue.then(fn, fn);
  _settingsQueue = p.catch(() => {});
  return p;
};
export const withSettingsLock = (fn) => {
  // N-108：chrome.storage 无事务，仅模块内 Promise 队列挡不住 SW 与扩展页两个上下文交错「读-改-写」。
  // Web Locks API（navigator.locks）在同源 Window 与 MV3 ServiceWorker 间共享命名锁，把
  // 「重读最新 raw settings → 合并 → storageSet」整个临界区跨上下文串行化；无 navigator.locks 时回落模块队列。
  let locks = null;
  try { locks = globalThis.navigator && globalThis.navigator.locks; } catch { locks = null; }
  if (locks && typeof locks.request === 'function') {
    try {
      return locks.request('moox-settings-rmw', { mode: 'exclusive' }, () => withLocalSettingsLock(fn));
    } catch { /* 非安全上下文/异常时回落本地锁 */ }
  }
  return withLocalSettingsLock(fn);
};

// ---------- 统一 HTTP 封装（审查汇总 P1-1：超时 + 结构化错误） ----------
// 此前 auth/sync/models/options 各自裸 fetch 且多处完全没有超时：半开连接下自动同步
// 静默挂起到 SW 被回收、设置页按钮永久转圈。统一默认 30s 总超时（覆盖到响应体读完），
// 错误带 kind（timeout/network）供调用方分支；调用方禁止再对 e.message 做正则匹配。

// ---------- 运行时错误文案（v4.18.1 双语）：throw new Error(errMsg('code', ...)) ----------
// 此前 throw 的中文串在英文界面原样露出（v4.16.1 审查 P1-1 最大遗留项）。语言随 getSettings
// 的 mxLang 缓存（页面与 SW 各自维护，默认 zh）；未知 code 原样返回兜底；{n} 位置插值。
// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// 设置默认值（云端服务默认指向 Moox 后台占位域名，见下方 config.json 覆盖说明）
// 环境判定：商店安装的扩展 manifest 带 update_url（生产）；解压加载没有（开发/测试）。
// 直接读 manifest，避免为判定引入 management 权限。
export const MOOX_ENV = (() => {
  try { return chrome.runtime.getManifest().update_url ? 'production' : 'dev'; } catch { return 'dev'; }
})();

export const MOOX_CLOUD = {
  // 默认地址分环境：测试用本机 8787（server 默认端口），生产用官方域名占位
  account: MOOX_ENV === 'dev' ? 'http://127.0.0.1:8787' : 'https://api.moox.local',
  ai: 'https://ai.moox.local/v1',
  dav: 'https://dav.moox.local/moox/backup.json',   // batch-06 C1：路径 /keptab/→/moox/（旧备份文件需手动改名或重备）
  home: 'https://moox.local',
};

export const DEFAULT_SETTINGS = {
  rlGroups: [],   // 稍后读自定义分组 [{ id, name, order }]（随设置同步）
  // AI 助手（OpenAI 兼容）
  aiBaseUrl: MOOX_CLOUD.ai,
  aiApiKey: '',
  // v5.0：默认空——云端模式下模型一律以 /api/v2/ai/models 下发白名单为准（进页静默刷新 +
  // 发送前兜底，见 aipage.js），预置字面量会撞服务端 MODEL_NOT_ALLOWED
  aiModel: '',
  // WebDAV
  webdavUrl: MOOX_CLOUD.dav,
  webdavUser: '',
  webdavPassword: '',
  webdavPath: '/moox/backup.json',   // batch-06 C1：旧路径 /keptab/backup.json 文件需手动迁移
  webdavAutoSync: 'off',
  // 服务器（账号/AI/订阅的唯一服务端；默认指向 Moox 云。显式清空 = 未登录纯本地模式，
  // 登录/注册引导会指向设置页配置）
  accountServer: MOOX_CLOUD.account,
  accountAutoSync: 'off',  // 账号通道每 30 分钟自动双向同步（需已登录）
  // 主题（默认深邃夜空 · 暗色）
  mxTheme: { preset: 'midnight', mode: 'dark', customAccent: '' },
  // 界面语言（R24）：zh 中文 / en English，详见 js/i18n.js
  mxLang: 'zh',
  // 交互
  listHoverBar: 'on',        // 便签列表行悬停操作条
  rlDefaultFilter: 'all',    // 稍后读默认筛选 all | unread
  rlConfirmClear: 'on',      // 清空稍后读前确认
  rlAutoSummarize: 'off',    // 加入稍后读时自动 AI 总结
  rlShowUrl: 'on',           // 稍后读条目显示 URL 行
  contextMenuEnabled: 'on',  // 网页右键 Moox 菜单
  webHoverMenu: 'off',       // 网页链接悬停菜单（内容脚本，默认关闭零开销）
  // 标签浏览（对齐 moox 树图 #4）
  switchToOpenedTab: 'stay',       // 恢复标签后：stay 停留在 Moox / switch 切换到新标签
  updateTitleOnDuplicate: 'keep',  // 收纳重复标签：keep 保留原标题 / latest 使用最新标题
  urlDisplay: 'none',              // 标签行 URL 副行：none / abbr / domain / full
  groupTitleClickAction: 'edit',   // 清单标题单击：edit 编辑 / restore 恢复
  copyToClipboardFormat: 'rich',   // 复制格式：url / url-title / title-url / markdown / rich
  moveMooxToCurrentWindowOnOpen: 'switch', // 打开 Moox：switch 切换既有窗口 / move 移到当前窗口
  // 回收站自动清理（B15）：超过 N 天的回收站清单自动彻底删除；0 = 关闭
  trashAutoPurgeDays: 30,
  // AI 助手（B29）：生成参数与助手页状态
  aiSystemPrompt: '',
  aiTemperature: 0.7,
  aiMaxTokens: 0,        // 0 = 不传（服务端默认）
  aiHistoryRounds: 10,   // 携带的历史轮数（1 轮 = user+assistant）
  aiModelList: [],       // 最近一次拉取的模型 id 列表（旧单 Provider 兼容字段）
  aiCloudSync: 'off',    // B31 AI 会话云端同步（远程账号下跨设备共享；需服务端 v1.9.0+）
  // AI 管理中枢（v4.16.0）：Multi-provider / Prompt 管理 / 技能库 / MCP 服务器
  aiProviderList: [],    // [{id,name,baseUrl,apiKey,models[]}]
  aiProviderActive: '',  // 当前生效 Provider id；空 = 兼容旧 aiBaseUrl/aiApiKey
  aiPromptList: [],      // [{id,name,content}] 系统提示词管理
  aiPromptActive: '',    // 当前生效 Prompt id；空 = 兼容旧 aiSystemPrompt
  aiSkillList: [],       // 自定义技能 [{id,name,icon,prompt}]（内置技能见 AI_SKILL_PRESETS）
  aiMcpServers: [],      // [{id,name,url,token,enabled}] 远程 MCP（Streamable HTTP）
  // 同步元数据
  lastSyncTime: 0,
  lastSyncChannel: '',
  lastSyncVersion: 0,   // 账号通道云端快照版本（乐观锁基准；0 = 从未同步过）
  // batch-07 F-03：逐键修改时间（{key: ts}）。settings 整包 LWW 会让并发改不同键的设备互相回滚，
  // 改为按 key 比较；缺省（老快照/老客户端）回落 settings.updatedAt，保持向后兼容。
  settingsKeyAt: {},
  // N-04：凭据列表的逐条墓碑 { list: { id: ts } }。Provider/MCP 的「远端没有」既可能是
  // 旧设备没同步到，也可能是别处已删除；没有墓碑时只能按「保守保留」处理（F-12），
  // 删除就永远传播不出去。有墓碑后按 id 剔除，90 天 GC。
  credTombstones: {},
  // 认证首屏 v3：用户协议/隐私政策勾选记忆（2026-11-08，随设置快照同步）
  legalAgreedV1: false,
  // 稍后读悬浮 AI 助手（W3）：默认开（2026-11-13 老板反馈「在哪？」——默认关导致不可见）；
  // 设置页仍可关闭（悬浮物防打扰诉求保留为可选项）
  rlAiAssistant: 'on',
};

// 产品化部署域替换（不改编译产物）：发布管线在扩展根目录放一个 config.json 即可
// 覆盖全部服务地址，开发调试不提供该文件时静默走占位默认：
//   { "account": "https://api.your-domain.com",
//     "ai": "https://api.your-domain.com/v1",
//     "dav": "https://dav.your-domain.com/moox/backup.json",
//     "home": "https://your-domain.com",
//     "beta": true }
// 注意：不能用顶层 await（MV3 service worker 模块不支持，会导致 SW 注册失败、扩展无法加载），
// 用 promise 链在求值后异步合并；DEFAULT_SETTINGS 已构建的部分同步修正。
// 客户端 beta 标志（config.json "beta" 覆盖，默认 true）：只控制订阅方案区显示「沙箱演示」提示与徽标，
// 不隐藏付费方案卡、也不禁用沙箱购买按钮（内测沙箱需保留演示购买闭环）。
// 真实下单锁由服务端 MOOX_BETA + 支付驱动门控（服务端拒绝时返回 403 BETA_LOCKED，前端据此临时禁用购买按钮）。
export let MOOX_BETA = true;
// config.json 加载（惰性自愈）：SW 冷启动的模块求值期 fetch 可能失败（本机 headless 实测），
// 失败不置 _cfgLoaded——下一次 getSettings（SW 已暖，fetch 可用）重新尝试，配置最终一致；
// 页面端首次即成功，行为不变。仍不能用顶层 await（MV3 SW 模块不支持）。
let _cfgLoaded = false;
const loadConfig = async () => {
  if (_cfgLoaded) return;
  try {
    const r = await fetch(chrome.runtime.getURL('config.json'), { cache: 'no-store' });
    if (r.ok) {
      const cfg = await r.json();
      if (cfg && typeof cfg === 'object') {
        Object.assign(MOOX_CLOUD, cfg);
        if (cfg.ai) DEFAULT_SETTINGS.aiBaseUrl = cfg.ai;
        if (cfg.dav) DEFAULT_SETTINGS.webdavUrl = cfg.dav;
        if (cfg.account) DEFAULT_SETTINGS.accountServer = cfg.account;
        if (typeof cfg.beta === 'boolean') MOOX_BETA = cfg.beta;
        _cfgLoaded = true;
        return;
      }
    }
    // 404/非对象：视为已加载（部署方未提供 config.json），避免每次 getSettings 空转
    _cfgLoaded = true;
  } catch (e) {
    console.error('[mx-cfg] fetch fail, will retry on next getSettings:', e && e.message);
  }
};
try {
  var _mooxCfgReady = loadConfig();
} catch { /* 非扩展环境忽略 */ }
// 读取设置前等待 config.json 合并完成（本地文件毫秒级，已 resolve 时零开销）：
// 否则 SW 唤醒后立刻 getSettings 会拿到占位域，早期保存会把占位域写死进 storage（I9）
export const configReady = (typeof _mooxCfgReady === 'object' && _mooxCfgReady && typeof _mooxCfgReady.then === 'function')
  ? _mooxCfgReady : Promise.resolve();

// 设置键统一存 storage.local 的 settings 对象内（N-121 起 options.js 全部键统一走 saveSettings；
// 常量保留导出仅为兼容既有 import，不再作为「写 settings 还是写顶层」的分流依据）。
export const MOOX_SETTING_KEYS = [
  'mxTheme', 'mxLang', 'listHoverBar', 'rlDefaultFilter', 'rlConfirmClear', 'rlAutoSummarize', 'rlAiAssistant',
  'rlShowUrl', 'contextMenuEnabled', 'webHoverMenu', 'switchToOpenedTab', 'updateTitleOnDuplicate',
  'urlDisplay', 'groupTitleClickAction', 'copyToClipboardFormat', 'moveMooxToCurrentWindowOnOpen',
  'accountAutoSync', 'trashAutoPurgeDays',
  'aiSystemPrompt', 'aiTemperature', 'aiMaxTokens', 'aiHistoryRounds', 'aiModelList', 'aiCloudSync',
  'aiProviderList', 'aiProviderActive', 'aiPromptList', 'aiPromptActive', 'aiSkillList', 'aiMcpServers',
];

// 落盘前需加密的字段：字符串 = settings 顶层字段；{list, field} = 列表内逐项加密的字段
// （v4.16.0 Multi-provider 的 apiKey 与 MCP token 曾漏在白名单外明文落盘，审查汇总 P0-1）
const SECRET_FIELDS = [
  'webdavPassword', 'aiApiKey', 'notionToken',
  { list: 'aiProviderList', field: 'apiKey' },
  { list: 'aiMcpServers', field: 'token' },
];

// N-121：旧 Keptab 设置键一次性迁移进 settings 并删除顶层键，消除「顶层/settings 活双轨」。
// 迁移完成后 getSettings 绝不再用顶层值覆盖 merged，saveSettings 也正常把这 10 个键保存在 settings 内。
export const LEGACY_TOP_KEYS = [
  'startupLaunch', 'browserAction', 'restoreRemovel', 'duplicatedTabs', 'pinnedTabs',
  'restoreWindow', 'browserTabGroups', 'showTree', 'showFavicon', 'colorTheme',
];
const LEGACY_TOP_MIGRATED_FLAG = 'mxLegacyTopKeysMigratedV1';
let _legacyMigratedPromise = null;

export const migrateLegacyTopKeysOnce = () => {
  if (!_legacyMigratedPromise) {
    _legacyMigratedPromise = withSettingsLock(async () => {
      const probe = Object.assign({ settings: {}, [LEGACY_TOP_MIGRATED_FLAG]: false },
        Object.fromEntries(LEGACY_TOP_KEYS.map((k) => [k, null])));
      const got = await storageGet(probe);
      if (got[LEGACY_TOP_MIGRATED_FLAG] === true) return;
      const rawSettings = (got.settings && typeof got.settings === 'object' && !Array.isArray(got.settings))
        ? JSON.parse(JSON.stringify(got.settings)) : {};
      const keyAt = (rawSettings.settingsKeyAt && typeof rawSettings.settingsKeyAt === 'object' && !Array.isArray(rawSettings.settingsKeyAt))
        ? rawSettings.settingsKeyAt : {};
      // 取值策略：settings 内该键已有显式 settingsKeyAt 修改戳（用户经 saveSettings 改过）时保留 settings 值；
      // 否则顶层旧值是旧 vendor/options 双轨写入的活跃值，迁入 settings 并补打时间戳。随后删除全部 10 个顶层键。
      const nowTs = Date.now();
      for (const k of LEGACY_TOP_KEYS) {
        if (got[k] === null || got[k] === undefined) continue;
        const hasSettingsStamp = typeof keyAt[k] === 'number' && keyAt[k] > 0;
        if (!hasSettingsStamp) {
          rawSettings[k] = got[k];
          keyAt[k] = nowTs;
        }
      }
      rawSettings.settingsKeyAt = keyAt;
      await storageSet({ settings: rawSettings });
      await storageRemove(LEGACY_TOP_KEYS);
      await storageSet({ [LEGACY_TOP_MIGRATED_FLAG]: true });
    }).catch((e) => { _legacyMigratedPromise = null; throw e; });
  }
  return _legacyMigratedPromise;
};

// 纯合并 + 解密（不写 storage、不加锁、不触发顶层迁移）：getSettings 与 saveSettings 锁内重读 raw 共用。
// saved = { settings: rawSettingsObj, hoverMenu: rawHoverMenu }；返回深拷贝/解密后的 merged 与 needsEncrypt 标记。
const _buildSettingsFromSaved = async (saved) => {
  const src = (saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)) ? saved.settings : {};
  const merged = Object.assign({}, DEFAULT_SETTINGS, src, {
    listHoverBar: src.listHoverBar || saved.hoverMenu || DEFAULT_SETTINGS.listHoverBar,
  });
  setErrLang(merged.mxLang);   // 错误文案语言随设置刷新（页面与 SW 各自缓存，client-core/err.js 持有）
  for (const k of Object.keys(merged)) if (Array.isArray(merged[k])) merged[k] = merged[k].slice();
  if (merged.settingsKeyAt && typeof merged.settingsKeyAt === 'object') {
    merged.settingsKeyAt = Object.assign({}, merged.settingsKeyAt);
  }
  if (merged.credTombstones && typeof merged.credTombstones === 'object') {
    merged.credTombstones = JSON.parse(JSON.stringify(merged.credTombstones));
  }
  // 凭据列表数组元素深拷贝：解密/回填时绝不可改写调用方 raw.settings 内共享的对象引用
  for (const f of SECRET_FIELDS) {
    if (typeof f !== 'string' && Array.isArray(merged[f.list])) {
      merged[f.list] = merged[f.list].map((it) => (it && typeof it === 'object' ? Object.assign({}, it) : it));
    }
  }
  let needsEncrypt = false;
  const undecrypted = {};
  for (const f of SECRET_FIELDS) {
    if (typeof f === 'string') {
      if (isSecretEnvelope(merged[f])) {
        const raw = merged[f];
        const r = await decryptSecretStrict(raw);
        if (r.ok) merged[f] = r.value;
        else { merged[f] = ''; undecrypted[f] = raw; }
      }
    } else {
      const arr = merged[f.list];
      if (Array.isArray(arr)) {
        for (const it of arr) {
          if (!it || typeof it !== 'object') continue;
          if (isSecretEnvelope(it[f.field])) {
            const raw = it[f.field];
            const r = await decryptSecretStrict(raw);
            if (r.ok) it[f.field] = r.value;
            else { it[f.field] = ''; undecrypted[f.list + '/' + String(it.id) + '/' + f.field] = raw; }
          } else if (it[f.field]) {
            needsEncrypt = true; // 早期明文落盘的列表凭据：读取时顺手补加密迁移
          }
        }
      }
    }
  }
  if (Object.keys(undecrypted).length) merged._undecrypted = undecrypted;
  return { merged, needsEncrypt };
};

// 读路径明文补加密：只在传入的最新 rawSettings 上原地替换 SECRET_FIELDS 明文值为信封，
// 其它键与已加密信封原样保留；加密失败保持原明文（不丢凭据，下次保存重试）。
const _encryptPlaintextOnRaw = async (rawSettings) => {
  const nextRaw = JSON.parse(JSON.stringify(rawSettings || {}));
  let changed = false;
  for (const f of SECRET_FIELDS) {
    if (typeof f === 'string') {
      if (nextRaw[f] && !isSecretEnvelope(nextRaw[f])) {
        try { const enc = await encryptSecret(nextRaw[f]); if (enc !== nextRaw[f]) { nextRaw[f] = enc; changed = true; } } catch { /* 保持原值 */ }
      }
    } else if (Array.isArray(nextRaw[f.list])) {
      for (const it of nextRaw[f.list]) {
        if (!it || typeof it !== 'object' || !it[f.field] || isSecretEnvelope(it[f.field])) continue;
        try { const enc = await encryptSecret(it[f.field]); if (enc !== it[f.field]) { it[f.field] = enc; changed = true; } } catch { /* 保持原值 */ }
      }
    }
  }
  return { nextRaw, changed };
};

export const getSettings = async () => {
  // 注意：默认值对象中的值必须可 JSON 序列化（不能放 undefined）
  try { await configReady; } catch { /* config.json 加载失败：用占位默认 */ }
  await loadConfig();   // 自愈重试：冷启动首败后，本次 getSettings 再试一次（成功则立即生效）
  try { await migrateLegacyTopKeysOnce(); } catch { /* 迁移失败按当前 settings 读取，下次再试 */ }
  const saved = await storageGet({ settings: DEFAULT_SETTINGS, hoverMenu: DEFAULT_SETTINGS.listHoverBar });
  const { merged, needsEncrypt } = await _buildSettingsFromSaved(saved);
  if (needsEncrypt && !_inSaveSettings) {
    // N-108：迁移写回也走锁内重读最新 raw 只加密明文字段，绝不把本次读到的旧 merged 整包写回冲掉并发键。
    // 锁不可重入：saveSettings 内通过 _inSaveSettings 跳过本分支。
    try {
      await withSettingsLock(async () => {
        const fresh = await storageGet({ settings: {}, hoverMenu: null });
        const rawSettings = (fresh.settings && typeof fresh.settings === 'object') ? fresh.settings : {};
        const enc = await _encryptPlaintextOnRaw(rawSettings);
        if (enc.changed) await storageSet({ settings: enc.nextRaw });
      });
    } catch { /* 迁移失败不影响读取；下次保存时重试 */ }
  }
  return merged;
};

/** 逐键修改时间不参与"设置变更"判定：这些键是同步簿记或由专门逻辑处理 */
const SETTINGS_KEYAT_SKIP = new Set(['updatedAt', 'lastSyncTime', 'lastSyncChannel', 'lastSyncVersion',
  'settingsKeyAt', '_undecrypted', 'mxListTombstones', 'mxRlTombstones', 'credTombstones']);

// N-04：凭据列表删除时记逐条墓碑；重新加回同一 id 时清掉墓碑（同设备）。90 天 GC。
const CRED_LIST_KEYS = ['aiProviderList', 'aiMcpServers'];
const diffCredTombstones = (base, cur, next, ts) => {
  const tombs = JSON.parse(JSON.stringify(base && typeof base === 'object' ? base : {}));
  for (const k of CRED_LIST_KEYS) {
    if (!Array.isArray(cur[k]) || !Array.isArray(next[k])) continue;
    const before = new Set(cur[k].map((x) => x && String(x.id)));
    const after = new Set(next[k].map((x) => x && String(x.id)));
    const t = (tombs[k] = Object.assign({}, tombs[k] || {}));
    for (const id of before) if (id && !after.has(id)) t[id] = ts;
    for (const id of after) if (id) delete t[id];
    const cut = ts - 90 * 86400000;
    for (const [id, v] of Object.entries(t)) if (typeof v !== 'number' || v < cut) delete t[id];
  }
  return tombs;
};

// 对 settings 对象原位加密敏感字段（getSettings 迁移与 saveSettings 共用）
// raw = storage 中的原始 settings（含未解开的 enc:v1 信封）：加密不可用时回落到旧信封，
// 绝不把明文写盘（batch-07 F-08）。读路径迁移不传 raw，加密失败则保持原值（行为不变）。
// batch-07 N-08：返回 { dropped } —— 新填的明文因密钥不可用而无法加密、且没有旧信封可回落时，
// 该字段会被清空；调用方据此提示用户，而不是"保存成功但密码消失"。
const encryptSettingsSecrets = async (obj, raw) => {
  const rawSettings = raw || null;
  const dropped = [];
  for (const f of SECRET_FIELDS) {
    if (typeof f === 'string') {
      if (!obj[f]) continue;   // 明文 → 信封；信封保持不变
      const plain = obj[f];
      try { obj[f] = await encryptSecret(plain); }
      catch {
        if (rawSettings) obj[f] = rawSettings[f] || '';
        if (!obj[f] && typeof plain === 'string' && plain) dropped.push(f);
      }
    } else {
      const arr = obj[f.list];
      if (!Array.isArray(arr)) continue;
      const byId = new Map(((rawSettings && rawSettings[f.list]) || []).map((x) => [x && String(x.id), x]));
      for (const it of arr) {
        if (!it || typeof it !== 'object' || !it[f.field]) continue;
        const plain = it[f.field];
        try { it[f.field] = await encryptSecret(plain); }
        catch {
          if (rawSettings) {
            const r = byId.get(String(it.id));
            it[f.field] = (r && r[f.field]) || '';
          }
          if (!it[f.field] && typeof plain === 'string' && plain) dropped.push(`${f.list}/${it.id}/${f.field}`);
        }
      }
    }
  }
  return { dropped };
};

// saveSettings 内部会调 getSettings：重入标记让 getSettings 的明文迁移写跳过持锁
// （锁不可重入，且 saveSettings 自会整体加密写回，无需迁移写）
let _inSaveSettings = false;
// N-08：上一次 saveSettings 里因密钥不可用而未能保存的明文字段（path 列表）
let _lastDroppedSecrets = [];
/** 取走并清空上一次保存的凭据丢失告警（供设置页提示；无告警返回空数组） */
export const takeSaveWarnings = () => {
  const d = _lastDroppedSecrets;
  _lastDroppedSecrets = [];
  return d;
};

export const saveSettings = async (patch) => {
  try { await configReady; } catch { /* 占位默认 */ }
  try { await loadConfig(); } catch { /* 占位默认 */ }
  try { await migrateLegacyTopKeysOnce(); } catch { /* 迁移失败不阻断保存 */ }
  return withSettingsLock(async () => {
    _inSaveSettings = true;
    try {
      let next = null;
      // N-108：锁内先读 storage 当前最新原始 settings（含 enc:v1 信封）再解密合并，而非拿调用前的旧 getSettings 快照
      // 整包覆盖。withSettingsLock 只串行本上下文；跨上下文（SW vs 页面）若写后校验发现并发整包写冲掉了键，基于最新 raw 重试（有界 4 次）。
      for (let attempt = 0; attempt < 4; attempt++) {
        const rawStored = await storageGet({ settings: {}, hoverMenu: null });
        const latestRaw = (rawStored.settings && typeof rawStored.settings === 'object') ? rawStored.settings : {};
        const { merged: latestCur } = await _buildSettingsFromSaved({ settings: latestRaw, hoverMenu: rawStored.hoverMenu });
        next = Object.assign({}, latestCur, patch || {}, { updatedAt: now() });
        // F-03：记录本次 patch 里真实变化的键的修改时间；基底 settingsKeyAt 用 latestRaw（最新落盘）合并
        const keyAt = Object.assign({},
          (latestRaw.settingsKeyAt && typeof latestRaw.settingsKeyAt === 'object') ? latestRaw.settingsKeyAt : {},
          (latestCur.settingsKeyAt && typeof latestCur.settingsKeyAt === 'object') ? latestCur.settingsKeyAt : {});
        for (const k of Object.keys(patch || {})) {
          if (SETTINGS_KEYAT_SKIP.has(k)) continue;
          if (JSON.stringify(patch[k]) === JSON.stringify(latestCur[k])) continue;
          keyAt[k] = next.updatedAt;
        }
        const gcCut = next.updatedAt - 90 * 86400000;
        for (const [k, t] of Object.entries(keyAt)) {
          if (typeof t !== 'number' || t < gcCut) delete keyAt[k];
        }
        next.settingsKeyAt = keyAt;
        // N-04：合并阶段可能已学到远端墓碑（patch.credTombstones），以此为基底再叠加本地删除
        next.credTombstones = diffCredTombstones((patch && patch.credTombstones) || latestCur.credTombstones, latestCur, next, next.updatedAt);
        // F-04：解密失败的字段若本次未被显式改写，基于最新 raw 的密文回填（_undecrypted 不落盘）
        const und = latestCur._undecrypted || {};
        delete next._undecrypted;
        for (const [path, rawVal] of Object.entries(und)) {
          const parts = path.split('/');
          if (parts.length === 3) {
            const [list, id, field] = parts;
            const arr = next[list];
            if (!Array.isArray(arr)) continue;
            const it = arr.find((x) => x && String(x.id) === id);
            const patchArr = Array.isArray(patch?.[list]) ? patch[list] : null;
            const patchIt = patchArr ? patchArr.find((x) => x && String(x.id) === id) : null;
            const explicitField = Boolean(patchIt && typeof patchIt === 'object' && field in patchIt);
            if (it && !it[field] && !explicitField) it[field] = rawVal;
          } else if (!(path in (patch || {})) && !next[path]) {
            next[path] = rawVal;
          }
        }
        // N-121：LEGACY_TOP_KEYS 已迁入 settings，不再 delete next[k]。
        // encryptSecret 对已带 enc:v1: 前缀的信封原样返回不二次加密；传 latestRaw 供密钥不可用时回落旧信封。
        const enc = await encryptSettingsSecrets(next, latestRaw);
        _lastDroppedSecrets = enc.dropped;
        await storageSet({ settings: next });
        const after = (await storageGet({ settings: {} })).settings || {};
        let lost = false;
        for (const k of Object.keys(patch || {})) {
          if (k === '_undecrypted') continue;
          if (JSON.stringify(after[k]) !== JSON.stringify(next[k])) { lost = true; break; }
        }
        if (!lost) {
          for (const k of Object.keys(latestRaw)) {
            if (patch && Object.prototype.hasOwnProperty.call(patch, k)) continue;
            if (!Object.prototype.hasOwnProperty.call(after, k)) { lost = true; break; }
          }
        }
        if (!lost) break;
      }
      return next;
    } finally {
      _inSaveSettings = false;
    }
  });
};

// ---------- IndexedDB（复用原 keptab/lists） ----------
// 连接模块级复用：此前每次读写都 open→tx→close，主页一次 refresh 要开关连接十几次。
// versionchange 时主动关闭让位升级，下次操作自动重开。
// batch-06 C1：库改名 keptab→moox 后 blob 同步 open('moox',1)——版本锁死约束不变
//（moox 必须保持 version 1，blob 连接不关闭，>1 升级仍会被它 BLOCKED）。
// 阅读全文缓存独立库 moox-rl（原 keptab-rl，迁移见 legacy-migrate.js）。
let _dbConn = null;

// batch-07 F-01：统一"打开并校验 store"的入口。moox 版本被 blob 锁死为 1，
// 一旦库里缺 store 就无法靠升级补建（batch-06 迁移失败留下的 0 表空壳），只能删库重建。
// 旧写法 `new Promise(async (resolve, reject) => …)` 会吞掉执行器内的异常导致永挂，
// 一并改为 async 函数。
const openIdbChecked = (name, version, build) => new Promise((resolve, reject) => {
  const req = indexedDB.open(name, version);
  req.onupgradeneeded = () => { try { if (build) build(req.result); } catch { /* 由 store 检查兜底 */ } };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
  req.onblocked = () => reject(new Error('indexedDB blocked: ' + name));
});

const openIdbRepairing = async (name, version, stores, build) => {
  let db = await openIdbChecked(name, version, build);
  const missing = stores.filter((s) => !db.objectStoreNames.contains(s));
  if (!missing.length) return db;
  try { db.close(); } catch { /* 已关闭 */ }
  console.warn('[mx-db] 库缺表，删除重建：', name, missing.join(','));
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB repair blocked: ' + name));
  });
  return await openIdbChecked(name, version, build);
};

export const openDb = async (name = MOOX_DB, version = IDB_VERSION) => {
  if (name === MOOX_DB) {
    await ensureMigrated();   // batch-06 C1：新库首次读写前完成旧库迁移
    if (_dbConn) return _dbConn;
  }
  const db = await openIdbRepairing(name, version, [KEPTAB_STORE], (d) => {
    if (d.objectStoreNames.contains(KEPTAB_STORE)) return;
    const store = d.createObjectStore(KEPTAB_STORE, { keyPath: '_id' });
    store.createIndex('urls', 'urls', { multiEntry: true });
    store.createIndex('tags', 'tags', { multiEntry: true });
  });
  if (name === MOOX_DB) {
    _dbConn = db;
    db.onversionchange = () => { try { db.close(); } catch { /* 已关闭 */ } _dbConn = null; };
    db.onclose = () => { _dbConn = null; };
  }
  return db;
};

const withStore = async (mode, fn) => {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEPTAB_STORE, mode);
    const store = tx.objectStore(KEPTAB_STORE);
    let result;
    try { result = fn(store); } catch (e) { try { tx.abort(); } catch { /* ignore */ } reject(e); return; }
    tx.oncomplete = () => resolve(result && result.__req ? result.__req.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
};

export const dbGetAll = () => withStore('readonly', (s) => ({ __req: s.getAll() }));
export const dbPut = (item) => withStore('readwrite', (s) => s.put(item));
export const dbDelete = (id) => withStore('readwrite', (s) => s.delete(id));
// 批量单事务：逐条 await 是每条一个事务，首次同步/大合并 1000 条 = 1000 个串行事务
// （审查汇总 SYNC-1）；合并/导入走批量版本。
export const dbPutMany = (items) => withStore('readwrite', (s) => { for (const it of items) s.put(it); });
export const dbDeleteMany = (ids) => withStore('readwrite', (s) => { for (const id of ids) s.delete(id); });

// rlContent 存储（阶段 A 阅读全文缓存）：独立库 keptab-rl v1——keptab 的版本被遗留
// SW bundle 锁死在 1（见上），内容库物理隔离也符合「内容与元数据分存」设计。
// 记录 { id, url, gz: Uint8Array, bytes, ts }
const MOOX_RL_DB = 'moox-rl';                   // batch-06 C1：原 keptab-rl
const RL_CONTENT_STORE = 'rlContent';
let _rlContentConn = null;
const openRlContentDb = async () => {
  if (_rlContentConn) return _rlContentConn;
  await ensureMigrated();   // batch-06 C1
  const db = await openIdbRepairing(MOOX_RL_DB, 1, [RL_CONTENT_STORE], (d) => {
    if (!d.objectStoreNames.contains(RL_CONTENT_STORE)) d.createObjectStore(RL_CONTENT_STORE, { keyPath: 'id' });
  });
  _rlContentConn = db;
  db.onversionchange = () => { try { db.close(); } catch { /* 已关闭 */ } _rlContentConn = null; };
  db.onclose = () => { _rlContentConn = null; };
  return db;
};
const withContentStore = async (mode, fn) => {
  const db = await openRlContentDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RL_CONTENT_STORE, mode);
    const store = tx.objectStore(RL_CONTENT_STORE);
    let result;
    try { result = fn(store); } catch (e) { try { tx.abort(); } catch { /* ignore */ } reject(e); return; }
    tx.oncomplete = () => resolve(result && result.__req ? result.__req.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
};
export const rlContentGet = (id) => withContentStore('readonly', (s) => ({ __req: s.get(id) }));
export const rlContentPut = (rec) => withContentStore('readwrite', (s) => s.put(rec));
export const rlContentDelete = (id) => withContentStore('readwrite', (s) => s.delete(id));
export const rlContentGetAll = () => withContentStore('readonly', (s) => ({ __req: s.getAll() }));
export const rlContentClear = () => withContentStore('readwrite', (s) => s.clear());

// ---------- 消息 ----------
// MV3 冷启动竞态：SW 唤醒过程中首条消息可能整条未送达（监听器尚未注册完成）。
// A-107 整改：
//  ① 分级超时（client-core/timeouts.js MSG_TIMEOUTS）：默认 35s（SW httpFetch 默认 30s + 5s 余量），
//     只读 15s、下单/支付 45s、AI 非流式任务 75s、同步/导入导出 90s；显式 opts.timeoutMs / 旧 opts.timeout 优先。
//     超时返回 { errcode:-3, code:'MSG_TIMEOUT', mxCode:'MSG_TIMEOUT', kind:'timeout', errmsg }。
//  ② 自动重发仅限只读幂等白名单（READONLY_RETRYABLE_TYPES）或显式 opts.retryable===true，
//     且最多重发 1 次（120ms 后）——port closed 也可能发生在 SW 已执行副作用之后，非幂等写绝不自动重发。
//  ③ 下单类 type（subscription.order / order.create）或 opts.orderIntent===true：自动生成一次
//     clientRequestId 放入 data（本次 sendMsg 内所有尝试共用同一 id，供服务端幂等去重）。
// 注意：js/hover.js（内容脚本，不能 import ESM）内有一份单次重试实现，由对应 WP 评估同步。
// 契约：resolve({data}) 或 resolve({errcode, errmsg})，永不 reject。errcode：-1 通道错误，
// -2 无响应，-3 超时（A-12），其余为 SW 业务错误码。**调用方必须判 errcode**。
export const sendMsg = (type, data, opts = {}) => {
  const o = (typeof opts === 'number' && Number.isFinite(opts)) ? { timeout: opts } : (opts || {});
  const timeout = msgTimeoutForType(type, o);
  const retryable = o.retryable === true || isRetryableReadMsgType(type);
  const needOrderId = isOrderMsgType(type) || o.orderIntent === true;
  const payload = (needOrderId && data && typeof data === 'object' && !Array.isArray(data))
    ? Object.assign({}, data) : (needOrderId ? {} : data);
  if (needOrderId && !payload.clientRequestId) payload.clientRequestId = newClientRequestId();

  return new Promise((resolve) => {
    let tries = 0;
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish({
      errcode: -3,
      code: 'MSG_TIMEOUT',
      mxCode: 'MSG_TIMEOUT',
      kind: 'timeout',
      errmsg: `请求超时（${+(timeout / 1000).toFixed(2)}s），正在核对处理结果，请勿立即重复提交 / Request timed out (${+(timeout / 1000).toFixed(2)}s) — checking result before retry`,
      timeoutMs: timeout,
      clientRequestId: payload && payload.clientRequestId,
    }), timeout);
    const MAX_TRIES = retryable ? 2 : 1;   // 初次 + 最多 1 次重发
    const send = () => {
      tries++;
      try {
        chrome.runtime.sendMessage({ type, data: payload }, (res) => {
          const err = chrome.runtime.lastError;
          const coldMiss = !res && (!err || /receiving end|port closed|context/i.test(err.message || ''));
          if (coldMiss && tries < MAX_TRIES) { setTimeout(send, 120); return; }
          if (err) { finish({ errcode: -1, errmsg: err.message }); return; }
          finish(res || { errcode: -2, errmsg: 'no response' });
        });
      } catch (e) {
        finish({ errcode: -1, errmsg: (e && e.message) || String(e) });
      }
    };
    send();
  });
};

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// ---------- 服务端实时同步通知（SSE 长连接，页面直连） ----------
// SW 消息总线无法回传流式增量（R5 已确认的架构约束），SSE 与 AI 流式一样走页面直连。
// 服务端 /api/v2/events：event: hello（当前版本）→ event: change（版本变更），: ping 保活。
// 断流自动重连（退避 5s→60s 封顶）；close() 后彻底停止，不再重连。
export function connectSyncEvents({ serverUrl, token, onVersion, onAiChange, onState }) {
  const report = (st) => { try { if (typeof onState === 'function') onState(st); } catch { /* 忽略 */ } };
  const base = String(serverUrl || '').replace(/\/$/, '');
  if (!base || !token) throw new Error(errMsg('err.sync.noToken'));
  const ctrl = new AbortController();
  let stopped = false;
  let retryDelay = 5000;

  const handle = (j) => {
    // B32 域感知：snapshot=快照版本变更；ai=AI 会话变更（服务端 v1.10.0+）。
    // 旧服务端帧无 domain 字段 → 按 snapshot 处理，向后兼容。
    const domain = (j && j.domain) || 'snapshot';
    if (domain === 'ai') {
      if (typeof onAiChange === 'function') onAiChange();
      return;
    }
    const v = parseInt(j && j.version, 10) || 0;
    if (v > 0 && typeof onVersion === 'function') onVersion(v);
  };

  report('connecting');
  const open = async () => {
    while (!stopped) {
      // 每次尝试独立 signal：close() 的外层 ctrl 与「空闲超时」都能中止当前尝试，
      // 且中止后重连循环还能用新 signal 重新建连（外层 abort 则 stopped 已置位）
      const ac = new AbortController();
      const onOuterAbort = () => ac.abort();
      ctrl.signal.addEventListener('abort', onOuterAbort, { once: true });
      let idleTimer = 0;
      // 空闲超时（审查汇总 I4）：服务端 20s 一次 : ping 保活；90s 无任何字节视为
      // 半开连接（NAT/代理静默断开），主动中止走重连——否则状态永远「已连接」，
      // 云端变更全部丢失且用户不可感知。
      const bumpIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ac.abort(), 90000);
      };
      let res;
      try {
        res = await fetch(base + '/api/v2/events', {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
          cache: 'no-store',
          signal: ac.signal,
        });
      } catch { /* 网络故障/主动关闭/空闲超时：走退避重连 */ }
      if (stopped) { clearTimeout(idleTimer); ctrl.signal.removeEventListener('abort', onOuterAbort); return; }
      if (!res || !res.ok || !/text\/event-stream/.test(res.headers.get('content-type') || '')) {
        clearTimeout(idleTimer);
        ctrl.signal.removeEventListener('abort', onOuterAbort);
        // 401/403 = 令牌已失效（被吊销/改密）：重连无意义且自愈不可能（令牌闭包在连接里），
        // 停止重连并报离线；重新登录后由页面刷新重建。
        if (res && (res.status === 401 || res.status === 403)) { report('closed'); return; }
        report('reconnecting');
        await new Promise((r) => setTimeout(r, retryDelay));
        retryDelay = Math.min(retryDelay * 2, 60000);
        continue;
      }
      report('connected');
      retryDelay = 5000;
      try {
        bumpIdle();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bumpIdle();
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;  // event:/空行/: ping 注释行忽略
            let j = null;
            try { j = JSON.parse(line.slice(5).trim()); } catch { /* 半截行忽略 */ }
            if (j) handle(j);
          }
        }
      } catch { /* 断流/空闲超时：退避重连 */ }
      clearTimeout(idleTimer);
      ctrl.signal.removeEventListener('abort', onOuterAbort);
      report('reconnecting');
      if (stopped) return;
      await new Promise((r) => setTimeout(r, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  };
  open();
  return { close: () => { stopped = true; try { ctrl.abort(); } catch { /* 已关闭 */ } } };
}

// 关闭并作废模块级 SSE 单例（R1-code P1-2）：登出/换号/改址/开关关闭后旧连接必须关闭置空，
// 否则 watchRemoteSync 的 `if (_remoteSyncConn) return` 会把死连接当活连接永久复用。
const dropRemoteSyncConn = () => {
  if (_remoteSyncConn) { try { _remoteSyncConn.close(); } catch { /* 已关闭 */ } }
  _remoteSyncConn = null;
  _remoteSyncKey = '';
};

// 页面级实时跟随入口：远程账号 + （账号自动同步 或 AI 会话云同步）开启时建立 SSE 连接；
// 快照域版本变化 → 通知 SW 拉取合并（SW 广播 mx-data-changed 让所有打开页面刷新，含本页）；
// AI 会话域变化（B32）→ 通知 SW 广播 ai-chats，助手页监听后拉取云端会话合并。
// 条件不满足返回 null。页面 main() 会因 header 刷新/登录态变化重入（home/options/account 均是），
// 模块级单例防止重复建连。
// R1-code P1-2 整改：单例记录建连时的「服务器|账号|令牌」指纹。旧实现「重登录后沿用旧连接」
// 有致命盲区——登出后服务端吊销关闭连接，客户端对死令牌重连 401 永久停止（connectSyncEvents
// 的 closed 分支），而本函数重入时只看单例存在与否，换号/换服务器后的新令牌永远建不上连。
// 现按指纹比对：会话身份/令牌轮换/服务器地址任一变化 → 关闭旧连接置空，按新会话重建。
let _remoteSyncConn = null;
let _remoteSyncKey = '';
export async function watchRemoteSync() {
  try {
    const s = await getSettings();
    if ((s.accountAutoSync !== 'on' && s.aiCloudSync !== 'on') || !s.accountServer) {
      dropRemoteSyncConn();   // 开关关闭/未配服务器：连接随条件失效（原实现漏关，属连接泄漏）
      return null;
    }
    const res = await sendMsg('auth.session');
    const session = res && res.data;
    if (!session || session.mode !== 'remote' || !session.token) {
      dropRemoteSyncConn();   // 已登出/会话被清：连接必须随会话失效
      return null;
    }
    const key = String(s.accountServer).replace(/\/$/, '') + '|' + (session.email || '') + '|' + session.token;
    if (_remoteSyncConn && _remoteSyncKey !== key) dropRemoteSyncConn();   // 换号/轮换令牌/改址 → 重建
    if (_remoteSyncConn) return _remoteSyncConn;
    let timer = 0;
    _remoteSyncConn = connectSyncEvents({
      serverUrl: s.accountServer,
      token: session.token,
      onVersion: () => {   // 防抖：连续 change 事件合并为一次拉取（拉取本身 304 廉价）
        clearTimeout(timer);
        timer = setTimeout(() => { sendMsg('sync.remoteChanged').catch(() => {}); }, 800);
      },
      onAiChange: () => {  // B32：AI 会话域变更（SW 纯广播中转，合并仍在助手页）
        sendMsg('ai.remoteChanged').catch(() => {});
      },
      onState: (st) => {   // 连接状态落盘，供各页状态行展示（B10）
        // 同状态 60s 内跳过写盘：重连退避循环每轮都会回调，不节流就是一次 storage 写。
        // 注意「同状态也要在 60s 后刷新 at」：各页状态行按 120s 新鲜度判活，at 需保持新。
        const normalized = st === 'closed' ? 'offline' : st;
        const t0 = now();
        storageGet({ mxSseState: null }).then(({ mxSseState: prev }) => {
          if (prev && prev.state === normalized && t0 - (prev.at || 0) < 60000) return;
          return storageSet({ mxSseState: { state: normalized, at: t0 } });
        }).catch(() => {});
        // 401/403（令牌被吊销/改密/换号）→ 连接闭环报 closed：单例同步作废，
        // 允许下一次 watchRemoteSync 重入按当前会话重建（不再依赖整页刷新）
        if (st === 'closed' && _remoteSyncKey) dropRemoteSyncConn();
      },
    });
    _remoteSyncKey = key;
    return _remoteSyncConn;
  } catch { return null; }
}

// ---------- AI 管理中枢（v4.16.0）：Prompt / Skill / MCP（Provider 体系已于 v4.17 F2 移除） ----------

// 内置技能（一次性生效的提示词模板；自定义技能存 settings.aiSkillList）
export const AI_SKILL_PRESETS = [
  { id: 'sk-summarize', name: '总结', icon: '📝', prompt: '请对以下内容给出简洁总结：先一句话结论，再分点列出关键要点。' },
  { id: 'sk-translate', name: '翻译', icon: '🌐', prompt: '请将以下内容翻译成中文（若原文已是中文则翻译成英文），保留专业术语与格式。' },
  { id: 'sk-rewrite', name: '改写', icon: '✍️', prompt: '请改写以下内容，使其更清晰流畅，保持原意与语气。' },
  { id: 'sk-code', name: '解释代码', icon: '🧩', prompt: '请解释以下代码/命令的作用、关键逻辑与潜在问题，并给出改进建议。' },
];

export const getAiSkills = (s) => [
  ...AI_SKILL_PRESETS,
  ...(Array.isArray(s.aiSkillList) ? s.aiSkillList : []),
];

// 账号会话读取（P-117 破环）：与 auth.js getSession 共用 client-core/session-store.js 的同一工厂，
// 直接注入本模块 storageGet / decryptSecret，不再反向 import auth.js，任意加载顺序均无 TDZ。
const getSession = createSessionGetter({ storageGet, decryptSecret });
export { getSession as getAccountSession };

// 当前生效的 AI 服务配置（F2 v4.17：AI 全面转服务端代理；v5 起走 /api/v2/ai）。
// 规则：已登录云端账号 → 走账号服务器 /api/v2/ai/*（OpenAI 兼容，Bearer 会话令牌鉴权，
// 与 /api/v2/ai/sessions 云会话同一命名空间），模型只能从服务端下发的列表中选择；
// 未登录 → 抛 401 引导登录（「未登录 = 纯本地」，本机账号分支已随账号域移除）。
// 注意：getAccountSession 只是下方 re-export 的别名，模块内部必须用原绑定名 getSession。
export const getActiveAi = async (s) => {
  const session = await getSession();
  const fail = (msg) => { const err = new Error(msg); err.status = 401; err.errcode = 401; err.kind = 'auth'; return err; };
  if (!session || !session.token) throw fail(errMsg('err.ai.needLogin'));
  const server = String((s && s.accountServer) || '').replace(/\/$/, '');
  if (!server) throw fail(errMsg('err.ai.needServer'));
  return { baseUrl: server + '/api/v2/ai', apiKey: session.token, model: (s && s.aiModel) || '', provider: null, server: true };
};

// 当前生效的系统提示词（active Prompt 优先；旧数据回退 aiSystemPrompt）
export const getActiveSystemPrompt = (s) => {
  const list = Array.isArray(s.aiPromptList) ? s.aiPromptList : [];
  const cur = list.find((p) => p && p.id === s.aiPromptActive);
  if (cur) return cur.content || '';
  return s.aiSystemPrompt || '';
};

// ---------- AI 会话云端存储（B31；借鉴 Open WebUI 服务端会话库，Bearer 令牌鉴权；v5 走 /api/v2/ai/sessions） ----------
const aiCloudUrl = (serverUrl, suffix = '') => String(serverUrl || '').replace(/\/$/, '') + '/api/v2/ai/sessions' + suffix;

// 拉取云端会话（full=1 带正文）。返回 {sessions:[{id,title,updatedAt,messages}], deleted:{id:deletedAt}}；
// deleted 为服务端删除墓碑（server 1.14.0+，B36 删除传播），旧服务端无此字段按空处理。
// R1-code P2-9：三个 aiCloud 函数统一走 httpFetch（30s 超时 + 结构化 timeout|network 错误），
// 不再裸 fetch——半开连接下 AI 会话云同步此前可静默挂起（SSE 直连 fetch 不在此列，长连接例外）。
export async function aiCloudPull(serverUrl, token) {
  const res = await httpFetch(aiCloudUrl(serverUrl, '?full=1'), { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = res.json || {};
  return {
    sessions: Array.isArray(data.sessions) ? data.sessions : [],
    deleted: (data.deleted && typeof data.deleted === 'object' && !Array.isArray(data.deleted)) ? data.deleted : {},
  };
}

// A-114：处理服务端 HTTP 200 {saved:false, reason, updatedAt}（LWW stale / tombstone 拒绝）：
// - 仅 j.saved===true 返回 true；saved:false 绝不返回 true（返回 false，让调用方不判成功）。
// - stale：拉取云端最新会话按 updatedAt LWW 合并进本地存储（远端更新则替换本地过期副本，避免盲目重推覆盖远端）。
// - tombstone：尊重服务端删除墓碑——远端 deleted 时间戳或 j.updatedAt 不早于本地 updatedAt 时删除本地过期副本并记录墓碑；
//   若用户此后明确重新编辑产生更大 updatedAt（> 墓碑），保留本地新版本待后续回推（LWW 复活语义）。
// 注意：flushCloudPush（aipage.js）仅按 throw 入队重试、未判 false；此处已直接收敛 chrome.storage 本地数据，
// 且 false 不会被误判为成功（调用方布尔检查兼容属 Wave 2 aipage 收尾项）。
async function _reconcileAiPushRejection(serverUrl, token, localSession, j) {
  const reason = j && j.reason;
  if (reason !== 'stale' && reason !== 'tombstone') return;
  try {
    const remote = await aiCloudPull(serverUrl, token);
    const st = await storageGet({ mooxAiSessions: [], mooxAiTombstones: {}, mooxAiActive: '' });
    const sessions = Array.isArray(st.mooxAiSessions) ? st.mooxAiSessions.slice() : [];
    const tombstones = Object.assign({}, st.mooxAiTombstones || {});
    const id = localSession.id;
    const idx = sessions.findIndex((s) => s && s.id === id);
    const curLocal = idx >= 0 ? sessions[idx] : localSession;
    let changed = false;

    if (reason === 'tombstone') {
      const tombAt = Math.max(
        Number(tombstones[id]) || 0,
        Number(remote.deleted && remote.deleted[id]) || 0,
        Number(j.updatedAt) || 0,
      );
      if ((curLocal.updatedAt || 0) <= tombAt) {
        if (idx >= 0) { sessions.splice(idx, 1); changed = true; }
        if (tombstones[id] !== tombAt) { tombstones[id] = tombAt; changed = true; }
      }
    } else if (reason === 'stale') {
      const r = remote.sessions.find((s) => s && s.id === id);
      if (r && (r.updatedAt || 0) >= (curLocal.updatedAt || 0)) {
        const merged = Object.assign({}, curLocal, {
          title: r.title || curLocal.title || '',
          updatedAt: r.updatedAt || curLocal.updatedAt,
          messages: Array.isArray(r.messages) ? r.messages : curLocal.messages,
        });
        if (idx >= 0) sessions[idx] = merged; else sessions.push(merged);
        changed = true;
      }
      // 顺带把云端已记录的删除墓碑并入本地，避免其他已删副本再被重推
      for (const [tid, dt] of Object.entries(remote.deleted || {})) {
        if (typeof dt === 'number' && (!tombstones[tid] || dt > tombstones[tid])) { tombstones[tid] = dt; changed = true; }
      }
    }
    if (changed) {
      const patch = { mooxAiSessions: sessions, mooxAiTombstones: tombstones };
      if (!sessions.some((s) => s && s.id === st.mooxAiActive)) patch.mooxAiActive = sessions[0] ? sessions[0].id : '';
      await storageSet(patch);
    }
  } catch { /* 拉取合并失败不阻断 saved:false 判定与返回 false */ }
}

// 保存/更新单会话（upsert，按 id）。413 CAPACITY_EXCEEDED（权益容量执行点，CONTRACT §11.2）
// 经 planErrorFromRes 归一：文案含 used/limit 人性化显示 + err.mxCode，供展示层直接使用。
export async function aiCloudPush(serverUrl, token, session) {
  const res = await httpFetch(aiCloudUrl(serverUrl, '/' + encodeURIComponent(session.id)), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ title: session.title, updatedAt: session.updatedAt, messages: session.messages }),
  });
  if (!res.ok) throw planErrorFromRes(res) || new Error(`HTTP ${res.status}`);
  const j = res.json;
  if (j && j.saved === true) return true;
  if (j && j.saved === false) await _reconcileAiPushRejection(serverUrl, token, session, j);
  return false;
}

// 删除单会话（id 非空）或清空全部（id 传 ''）
export async function aiCloudDelete(serverUrl, token, id) {
  const res = await httpFetch(aiCloudUrl(serverUrl, id ? '/' + encodeURIComponent(id) : ''), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return true;
}

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// [client-core] 本段已抽取至 client-core/（re-export 见文件头，2026-11-11）

// ---------- 稍后读导出内容（B19；内容生成与下载分离，便于复用与测试） ----------
export const csvCell = (v) => {
  let str = String(v == null ? '' : v).replace(/"/g, '""');
  if (/^[=+\-@]/.test(str)) str = "'" + str;   // 公式注入防御：Excel 中 =/+/-/@ 开头按文本处理
  return '"' + str + '"';
};

export function exportReadLaterMarkdown(list) {
  const lines = ['# Moox 稍后读', '', `${new Date().toLocaleString()} · ${list.length} 条`, ''];
  for (const it of list) {
    lines.push(`- [${(it.title || it.url).replace(/\[|\]/g, '')}](${it.url})${it.readAt > 0 ? ' ✅' : ''}`);
    if (it.tags && it.tags.length) lines.push(`  - 标签: ${it.tags.map((x) => '#' + x).join(' ')}`);
    if (it.note) lines.push(`  - 备注: ${it.note.replace(/\n/g, ' ')}`);
    if (it.aiSummary) lines.push(`  - AI: ${it.aiSummary.replace(/\n/g, ' ')}`);
  }
  return lines.join('\n');
}

export function exportReadLaterCsv(list) {
  const head = ['title', 'url', 'addedAt', 'readAt', 'tags', 'note', 'aiSummary'].map(csvCell).join(',');
  const rows = list.map((it) => [
    it.title || it.url, it.url,
    it.addedAt ? new Date(it.addedAt).toISOString() : '',
    it.readAt > 0 ? new Date(it.readAt).toISOString() : '',
    (it.tags || []).join('|'), it.note || '', it.aiSummary || '',
  ].map(csvCell).join(','));
  return '﻿' + head + '\n' + rows.join('\n');
}

// ---------- 稍后读（存 chrome.storage.local，便于同步） ----------
export const getReadLater = async () => {
  const { readlater = [] } = await storageGet({ readlater: [] });
  return readlater;
};
export const setReadLater = async (items) => {
  await storageSet({ readlater: items, readlaterUpdatedAt: now() });
  return items;
};
// 稍后读删除墓碑（id → 删除时间）：与清单域 mxListTombstones 同构，随同步快照传播，
// 否则设备 A 删除的条目会被设备 B（或 A 自己）的下一次 pull 复活（审查汇总 P0-2）。
export const RL_TOMBSTONE_KEY = 'mxRlTombstones';
export const getRlTombstones = async () => {
  const obj = await storageGet({ [RL_TOMBSTONE_KEY]: {} });
  return obj[RL_TOMBSTONE_KEY] || {};
};
export const addRlTombstones = async (ids) => {
  const list = (ids || []).filter(Boolean).map(String);
  if (!list.length) return;
  const tombs = await getRlTombstones();
  const t = now();
  for (const id of list) tombs[id] = t;
  await storageSet({ [RL_TOMBSTONE_KEY]: tombs });
};
// URL 归一（2026-11-28，U-E）：去追踪参数、统一协议/主机大小写、去掉默认端口、尾斜杠与 hash，
// 用于稍后读去重。只处理 http(s)，其余原样返回。
const TRACKING_PARAMS = /^(utm_|spm|sc_|from$|ref$|fbclid|gclid|yclid|mc_cid|mc_eid|igshid|share_|si$)/i;
export function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return s;
  try {
    const u = new URL(s);
    const entries = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k));
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const qs = entries.map(([k, v]) => (v === '' ? encodeURIComponent(k) : encodeURIComponent(k) + '=' + encodeURIComponent(v))).join('&');
    let path = u.pathname.replace(/\/+$/, '');
    if (!path) path = '';
    const port = (u.port === '80' && u.protocol === 'http:') || (u.port === '443' && u.protocol === 'https:') ? '' : (u.port ? ':' + u.port : '');
    return u.protocol.toLowerCase() + '//' + u.hostname.toLowerCase() + port + path + (qs ? '?' + qs : '');
  } catch {
    return s;
  }
}

export const addReadLater = (item) => withRlLock(async () => {
  const items = await getReadLater();
  const rawUrl = (item.url || '').trim();
  // URL 协议白名单与导入/同步管道一致（安全审查 P2-1）：javascript:/data: 等不入库
  if (!/^https?:/i.test(rawUrl)) return { invalid: true, items };
  // 归一结果只用于去重（`?utm_*`、尾斜杠、大小写差异不再产生重复条目）；入库保留原始 URL（含 hash 与非追踪参数）
  const norm = normalizeUrl(rawUrl);
  if (items.some((x) => normalizeUrl(x.url) === norm)) {
    return { duplicated: true, items };
  }
  const entry = {
    id: uid(),
    url: rawUrl,
    title: item.title || rawUrl,
    addedAt: now(),
    updatedAt: now(),   // 同步合并键：已读/备注/标签/摘要编辑都要刷新，否则跨设备不收敛
    readAt: 0,
    tags: Array.isArray(item.tags) ? item.tags : [],
    note: item.note || '',
    aiSummary: '',
  };
  items.unshift(entry);
  await setReadLater(items);
  return { duplicated: false, entry, items };
});

// SPA 路由挂载代次：每次 hash 路由 render 递增，供异步视图 main() 判断续写是否仍属当前路由
export const routeEpoch = { value: 0 };
