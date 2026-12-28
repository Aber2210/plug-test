// 法务页（2026-11-08 认证首屏 v3 配套，裁决 B1）：用户协议 / 隐私政策初稿。
// 占位稿——「官方网站 / 支持邮箱 / 生效日期」为占位值，发布前替换（同 docs/隐私政策.md 的占位约定）。
// 载体为扩展内置静态页；发布后可经 config.json 将勾选行链接切到服务端托管 URL（无需改代码）。
// 渲染安全：全部内容为仓库内静态文案，el() + textContent 构建，无 innerHTML。
import { el } from './ui.js';
import { t, getLang } from './i18n.js';

const CONTACT = 'support@moox.local';   // 占位：发布前替换为真实邮箱

const DOCS = {
  terms: {
    zh: {
      title: '用户协议',
      updated: '版本 v0.1（初稿）',
      sections: [
        { h: '一、服务说明', ps: ['Moox 是一款本地优先的浏览器扩展，提供标签页收纳、稍后阅读管理等服务；Moox 云账号（下称「云服务」）为你提供跨设备同步、云端 AI 助手、订阅管理等可选能力。默认状态下全部数据保存在你自己的浏览器中，云服务需注册账号并主动开启。'] },
        { h: '二、账号与安全', ps: ['云账号以邮箱标识：可使用邮箱验证码登录（未注册邮箱验证成功后自动创建账号），或设置密码后使用密码登录。', '你须妥善保管账号凭据；请勿在他人设备上保存登录状态。云服务可能按订阅方案限制同时在线设备数，超出限制时最早的登录会话可能无法建立。', '找回密码通过邮箱验证码完成，重置成功后所有已登录会话将被吊销。'], ul: [] },
        { h: '三、可接受使用', ps: ['你承诺不利用 Moox 或云服务从事任何违反法律法规或侵犯他人权益的行为，包括但不限于：抓取、存储、传播违法违规内容；对服务端进行攻击、爬取或干扰；滥用 AI 接口（绕过配额、自动化批量请求等）。'], ul: [] },
        { h: '四、云同步与数据', ps: ['开启云同步后，你的清单、稍后读与设置快照将存储于 Moox 同步服务器，仅用于向你提供跨设备同步；凭据类敏感字段在同步快照中打码，不会上传明文。', '你在账号页可随时注销账号：注销即级联删除服务器上的账号、同步数据与 AI 会话（订单记录匿名化保留以履行财务义务）。'], ul: [] },
        { h: '五、订阅与付款', ps: ['Free 方案免费；Pro 方案按月/按年订阅，权益以订阅页展示为准（如每日 AI 次数、设备数、同步能力、存储容量）。', '付款通过下单页展示的支付渠道完成。沙箱/演示环境的支付为模拟流程，不产生真实扣款；正式渠道接入后，退款与发票按对应支付渠道及商家政策执行。', '订阅到期后权益回落至 Free 档；续费或重新购买即时恢复。'], ul: [] },
        { h: '六、AI 服务', ps: ['AI 功能将你主动提交的内容（网页正文节选或标题、你的提问）经 Moox 官方通道转发至所配置的大模型服务以生成结果；官方通道仅转发、不存储正文。', 'AI 生成的摘要、解读与建议可能存在错误，不构成专业意见，你应自行判断并核对。AI 按请求级计量，配额以订阅方案为准。'], ul: [] },
        { h: '七、知识产权', ps: ['Moox 扩展软件与云服务的著作权归 Moox 所有者；你存储与创作的内容归你所有。你在使用服务时须尊重第三方知识产权。'], ul: [] },
        { h: '八、免责声明与责任限制', ps: ['云服务按「现状」提供。在法律允许的最大范围内，Moox 不对因不可抗力、第三方服务（WebDAV 服务器、AI 服务商、支付渠道）或你的误操作导致的数据丢失或损失承担责任；建议你定期导出备份。'], ul: [] },
        { h: '九、服务变更与终止', ps: ['我们可能改进或调整云服务功能；重大变更会在扩展更新说明中标注。你可随时停止使用云服务并注销账号。'], ul: [] },
        { h: '十、条款变更与联系', ps: [`本协议更新后将随扩展版本发布。如有疑问请联系：${CONTACT}（占位，发布前替换）。`], ul: [] },
      ],
    },
    en: {
      title: 'Terms of Service',
      updated: 'Version v0.1 (draft)',
      sections: [
        { h: '1. About the service', ps: ['Moox is a local-first browser extension for tab stashing and read-later management. The Moox cloud account ("Cloud Services") adds optional capabilities: cross-device sync, the cloud AI assistant and subscription management. By default all data stays in your browser; Cloud Services require an account and opt-in.'] },
        { h: '2. Account & security', ps: ['Accounts are identified by email: sign in with an email code (new mailboxes are registered automatically on first successful sign-in) or with a password once set.', 'Keep your credentials safe; do not stay signed in on devices you do not control. Cloud Services may cap concurrent devices per plan; when the cap is reached new sessions cannot be created.', 'Password recovery uses an email code; a successful reset revokes all signed-in sessions.'], ul: [] },
        { h: '3. Acceptable use', ps: ['You must not use Moox or Cloud Services for anything unlawful or infringing, including storing or spreading prohibited content, attacking or scraping the service, or abusing the AI endpoint (quota evasion, automated bulk requests).'], ul: [] },
        { h: '4. Sync & your data', ps: ['When sync is enabled, snapshots of your lists, read-later items and settings are stored on Moox sync servers solely to serve sync to you; credential fields are masked in snapshots and never uploaded in plaintext.', 'You may delete your account at any time from the account page: deletion cascades to your account, sync data and AI chats on the server (order records are anonymized, not deleted, for financial compliance).'], ul: [] },
        { h: '5. Subscription & payment', ps: ['Free is free of charge; Pro is billed monthly or yearly with the entitlements shown on the plans page (daily AI usage, devices, sync, capacity).', 'Payments go through the channels shown at checkout. Sandbox/demo payments are simulated and never charge; once real channels are connected, refunds and invoices follow the respective channel and merchant policies.', 'Entitlements fall back to Free when a subscription expires and are restored immediately upon renewal or repurchase.'], ul: [] },
        { h: '6. AI services', ps: ['AI features forward the content you actively submit (page excerpt or title, your question) through the Moox official channel to the configured model provider; the official channel relays requests and stores no page content.', 'AI output may be wrong and is not professional advice — verify before relying on it. Usage is metered per request against your plan quota.'], ul: [] },
        { h: '7. Intellectual property', ps: ['The Moox extension and Cloud Services are owned by their author; content you create and store remains yours. Respect third-party intellectual property when using the services.'], ul: [] },
        { h: '8. Disclaimers & liability', ps: ['Cloud Services are provided "as is". To the maximum extent permitted by law, Moox is not liable for data loss or damage caused by force majeure, third-party services (WebDAV servers, AI providers, payment channels) or your own actions; export backups regularly.'], ul: [] },
        { h: '9. Changes & termination', ps: ['We may improve or adjust Cloud Services; material changes will be noted in extension release notes. You may stop using Cloud Services and delete your account at any time.'], ul: [] },
        { h: '10. Changes to these terms & contact', ps: [`Updates to these terms ship with extension releases. Questions: ${CONTACT} (placeholder, replace before release).`], ul: [] },
      ],
    },
  },
  privacy: {
    zh: {
      title: '隐私政策',
      updated: '版本 v0.1（初稿）',
      sections: [
        { h: '一、概述', ps: ['Moox 是一款本地优先的浏览器扩展。你的便签清单、稍后阅读、AI 会话等数据的权威存储位于你自己的浏览器（IndexedDB 与 chrome.storage），Moox 在默认状态下不收集、不上传任何数据，不含任何遥测/统计分析 SDK。'], ul: [] },
        { h: '二、数据存储与去向', ps: [], table: { head: ['数据', '存储位置', '何时离开你的设备'], rows: [['便签清单、回收站', '浏览器本地 IndexedDB', '仅当你主动开启同步或导出'], ['稍后阅读（含备注、标签、AI 摘要）', '浏览器本地 chrome.storage', '仅当你主动开启同步或导出'], ['AI 助手会话', '浏览器本地 chrome.storage', '仅当开启「AI 会话云同步」'], ['设置（含凭据）', '浏览器本地 chrome.storage，敏感字段 AES-GCM 加密落盘', '见下文同步与 AI 部分']] } },
        { h: '三、同步（完全可选，默认关闭）', ps: ['WebDAV 通道：你自行配置服务器地址与账号，快照（凭据字段打码）加密传输到你指定的服务器，其数据安全由该服务的隐私政策约束。', '账号云通道：注册 Moox 账号后，同样的快照内容存放到 Moox 同步服务器，仅用于跨设备同步——不出售、不用于广告、不与他人共享。', '两通道均可随时关闭；删除本地数据并卸载扩展后，可到 WebDAV 服务器或账号页删除云端副本。'], ul: [] },
        { h: '四、AI 功能（完全可选，默认关闭）', ps: ['使用 AI 总结/对话时，被总结网页的正文节选（或标题）与你的提问会发送到你配置的 AI 服务商（OpenAI 兼容接口）以生成结果。', 'Moox 官方 AI 通道仅转发请求、不存储正文；如使用第三方 AI 服务，数据处理遵循该服务商的隐私政策。不使用 AI 功能时，没有任何数据被发送。'], ul: [] },
        { h: '五、权限用途', ps: ['扩展申请 tabs/tabGroups/scripting 与站点权限仅用于「收纳标签页」「网页右键/悬停收纳与总结」；站点抓取仅在用户主动触发总结/阅读视图时发生，且拒绝访问内网地址。'], ul: [] },
        { h: '六、我们不做什么', ul: ['不收集浏览历史、不打广告标识、不做用户画像；', '不内嵌任何第三方统计/崩溃上报 SDK；', '不在未开启同步/AI 的情况下向任何服务器发送数据。'], ps: [] },
        { h: '七、数据删除', ul: ['本地：卸载扩展即删除全部本地数据（浏览器标准行为）；', '云端：账号页注销账号，即删除服务器上的账号与同步数据；', 'WebDAV：删除服务器上的备份文件即可。'], ps: [] },
        { h: '八、未成年人', ps: ['Moox 不面向 14 岁以下儿童收集任何信息。'], ul: [] },
        { h: '九、变更与联系', ps: [`政策更新会在扩展更新说明中标注。如有疑问：${CONTACT}（占位，发布前替换为真实邮箱）。`], ul: [] },
      ],
    },
    en: {
      title: 'Privacy Policy',
      updated: 'Version v0.1 (draft)',
      sections: [
        { h: '1. Overview', ps: ['Moox is a local-first browser extension. The authoritative storage for your notes, read-later items and AI chats is your own browser (IndexedDB and chrome.storage). By default Moox collects and uploads nothing and contains no telemetry or analytics SDK.'], ul: [] },
        { h: '2. Storage & where data goes', ps: [], table: { head: ['Data', 'Stored in', 'Leaves your device when'], rows: [['Lists, trash', 'Local IndexedDB', 'You enable sync or export'], ['Read-later (notes, tags, AI summaries)', 'Local chrome.storage', 'You enable sync or export'], ['AI assistant chats', 'Local chrome.storage', 'You enable "AI chat cloud sync"'], ['Settings (incl. credentials)', 'Local chrome.storage; sensitive fields AES-GCM encrypted at rest', 'See sync & AI below']] } },
        { h: '3. Sync (fully optional, off by default)', ps: ['WebDAV channel: you configure your own server; snapshots (credentials masked) travel encrypted to that server and its privacy policy governs it.', 'Account cloud channel: with a Moox account the same snapshot is stored on Moox sync servers solely for cross-device sync — never sold, used for ads, or shared.', 'Both channels can be turned off at any time; after removing local data and uninstalling, you can delete cloud copies via WebDAV or the account page.'], ul: [] },
        { h: '4. AI features (fully optional, off by default)', ps: ['When you use AI summarize/chat, the page excerpt (or title) and your question are sent to the configured AI provider (OpenAI-compatible) to produce the result.', 'The Moox official AI channel relays requests and stores no page content; third-party providers process data under their own privacy policies. With AI off, no data is sent anywhere.'], ul: [] },
        { h: '5. Permissions', ps: ['tabs/tabGroups/scripting and site permissions exist solely for stashing tabs and the right-click/hover stash-and-summarize features; site fetching only happens on user-initiated summarize/reader actions and never touches intranet addresses.'], ul: [] },
        { h: '6. What we do not do', ul: ['No browsing-history collection, no ad identifiers, no profiling;', 'No third-party analytics or crash-reporting SDKs;', 'No data leaves your device unless sync or AI is enabled.'], ps: [] },
        { h: '7. Data deletion', ul: ['Local: uninstalling the extension deletes all local data (standard browser behavior);', 'Cloud: delete your account on the account page — server-side account and sync data are removed;', 'WebDAV: delete the backup file on your server.'], ps: [] },
        { h: '8. Minors', ps: ['Moox does not collect information from children under 14.'], ul: [] },
        { h: '9. Changes & contact', ps: [`Policy updates ship in the extension release notes. Questions: ${CONTACT} (placeholder, replace with a real address before release).`], ul: [] },
      ],
    },
  },
};

function renderSection(sec) {
  const box = el('div', {},
    el('h2', {}, sec.h),
    ...(sec.ps || []).map((p) => el('p', {}, p)));
  if (sec.ul && sec.ul.length) box.append(el('ul', {}, ...sec.ul.map((li) => el('li', {}, li))));
  if (sec.table) {
    box.append(el('table', {},
      el('tr', {}, ...sec.table.head.map((h) => el('th', {}, h))),
      ...sec.table.rows.map((r) => el('tr', {}, ...r.map((c) => el('td', {}, c))))));
  }
  return box;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const docKey = params.get('doc') === 'privacy' ? 'privacy' : 'terms';
  const lang = getLang() === 'en' ? 'en' : 'zh';
  const doc = DOCS[docKey][lang] ?? DOCS[docKey].zh;
  document.title = `Moox · ${doc.title}`;
  const root = document.getElementById('root');
  root.innerHTML = '';
  root.append(
    el('div', { class: 'mx-legal' },
      el('h1', {}, doc.title),
      el('div', { class: 'mx-legal-meta' }, doc.updated + ' · ' + t('legal.draftNote')),
      ...doc.sections.map(renderSection)));
}

main().catch((e) => {
  const root = document.getElementById('root');
  root.innerHTML = '';
  root.append(el('div', { class: 'kt-msg error', style: 'margin:2rem' }, String((e && e.message) || e)));
});
