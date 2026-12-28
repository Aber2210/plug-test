//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费：扩展端经 js/common.js 同源 import 并 re-export（页面/SW/auth/sync 自 js/common.js 引入）；Web 端当前未直接 import 本目录文件（后续若需消费请直接 import 源，vendor 生成物不入库）。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';

let _errLang = 'zh';
export const ERR_STRINGS = {
  zh: {
    'err.http.timeout': '请求超时（{0} 秒）',
    'err.http.network': '网络请求失败: {0}',
    'err.auth.badEmail': '邮箱格式不正确',
    'err.auth.pwdRule': '密码至少 8 位，且需同时包含字母和数字',
    'err.auth.needInput': '请输入邮箱和密码',
    'err.auth.needOtp': '请输入邮箱验证码',
    'err.auth.needOldNew': '请输入旧密码与新密码',
    'err.auth.needPwdConfirm': '请输入密码确认',
    'err.auth.needLogin': '未登录：请先登录云端账号',
    'err.auth.verifyFail': '验证失败，请稍后再试',
    'err.auth.badReq': '请求参数不完整',
    'err.auth.noServer': '未配置服务器：请先在 设置 → 数据管理 填写服务器地址',
    // better-auth 原生错误码本地化（波次 V 契约问题③：/api/v2/auth/** 平铺 {message,code} 文案
    // 固定英文，auth.js apiError 按码映射；码集=实测普查见 CONTRACT.md §3.15）
    'err.ba.INVALID_OTP': '验证码不正确或已过期',
    'err.ba.INVALID_EMAIL_OR_PASSWORD': '邮箱或密码不正确',
    'err.ba.EMAIL_NOT_VERIFIED': '邮箱尚未验证：验证码已发送，请查收后完成验证',
    'err.ba.BANNED_USER': '账号已被停用，请联系支持',
    'err.ba.INVALID_EMAIL': '邮箱格式不正确',
    'err.ba.INVALID_PASSWORD': '密码不正确',
    'err.ba.MISSING_OR_NULL_ORIGIN': '请求缺少来源标识（Origin）',
    'err.ba.VALIDATION_ERROR': '提交内容格式有误，请检查后重试',
    'err.ba.PASSWORD_TOO_SHORT': '密码至少 8 位，且需同时包含字母和数字',
    'err.ba.PASSWORD_TOO_LONG': '密码过长（最多 128 位）',
    'err.ba.USER_ALREADY_EXISTS': '该邮箱已被使用',
    'err.ai.reqTimeout': 'AI 请求超时（{0} 秒），请检查服务地址或稍后再试',
    'err.ai.timeoutGeneric': 'AI 请求超时，请检查服务地址或稍后再试',
    'err.ai.idleTimeout': 'AI 响应超时（连续 60 秒无输出）',
    'err.ai.fail': 'AI 请求失败：{0}',
    'err.ai.http': 'AI 请求失败 HTTP {0}: {1}',
    'err.ai.parseFail': 'AI 响应解析失败：{0}',
    'err.ai.empty': 'AI 返回内容为空',
    'err.ai.streamFail': 'AI 流式读取失败：{0}',
    'err.ai.notConfigured': '尚未配置 AI 服务（需登录云端账号）',
    'err.ai.needLogin': '使用 AI 助手需先登录（用户中心 → 登录）',
    'err.ai.needServer': 'AI 助手需配置服务器（设置 → 数据管理 → 服务器）',
    'err.ai.modelsNeedLogin': '需登录云端账号后获取模型列表',
    'err.ai.badUrl': '链接不合法',
    'err.ai.intranet': '该链接指向本机或内网地址，出于安全考虑不予抓取',
    'err.ai.intranetRedir': '该链接重定向到本机或内网地址，出于安全考虑不予抓取',
    'err.ai.fetchTimeout': '页面抓取超时（{0} 秒）',
    'err.ai.fetchFail': '页面抓取失败: {0}',
    'err.ai.fetchHttp': '页面抓取失败 HTTP {0}',
    'err.ai.readTimeout': '页面正文读取超时（{0} 秒）',
    'err.ai.readFail': '页面正文读取失败: {0}',
    'err.ai.notWeb': '该链接不是可分析的网页内容',
    'err.sync.badFormat': '同步文件格式不正确',
    'err.sync.stale': '云端已有更新的版本，请先拉取合并',
    'err.sync.davStale': '云端备份已被其他设备更新，请先拉取合并后再推送',
    'err.sync.davUpFail': 'WebDAV 上传失败: HTTP {0}',
    'err.sync.davDownFail': 'WebDAV 下载失败: HTTP {0}',
    'err.sync.davNone': 'WebDAV 上暂无备份文件',
    'err.sync.davBadJson': 'WebDAV 备份文件不是有效 JSON',
    'err.sync.cloudNone': '云端暂无备份数据',
    'err.sync.cloudUpFail': '账号同步上传失败: HTTP {0}',
    'err.sync.cloudDownFail': '账号同步下载失败: HTTP {0}',
    'err.sync.cloudBadJson': '云端备份数据不是有效 JSON',
    'err.sync.notOpen': '同步服务暂未开放（服务端尚未实现）',
    'err.sync.noDav': '未配置 WebDAV 地址',
    'err.sync.noServer': '未配置服务器（未登录为纯本地模式，网络同步请使用 WebDAV 或登录云端账号）',
    'err.sync.noToken': '实时同步缺少服务器地址或令牌',
    // 权益执行点错误（CONTRACT §11.2）：403 SYNC_NOT_IN_PLAN / 413 CAPACITY_EXCEEDED（体含 used/limit）
    // P2-3 口径：413 的 used 为含本次被拒写入的预估总量，非 me/usage 已占用值——文案改为「写入后」口径
    'err.ent.syncNotInPlan': '当前方案不含云同步权益，升级 Pro 解锁标签页与稍后读同步',
    'err.ent.capacity': '本次写入将超出云端容量（写入后约 {0} / {1}），请清理数据或升级 Pro',
    'err.rl.notFound': '稍后读条目不存在',
    'err.mcp.noResult': 'SSE 响应中没有 JSON-RPC 结果',
    'err.page.loadFail': '页面加载失败：',
  },
  en: {
    'err.http.timeout': 'Request timed out ({0}s)',
    'err.http.network': 'Network request failed: {0}',
    'err.auth.badEmail': 'Invalid email address',
    'err.auth.pwdRule': 'Password must be at least 8 characters with letters and numbers',
    'err.auth.needInput': 'Please enter email and password',
    'err.auth.needOtp': 'Please enter the email verification code',
    'err.auth.needOldNew': 'Please enter both old and new passwords',
    'err.auth.needPwdConfirm': 'Please enter your password to confirm',
    'err.auth.needLogin': 'Not signed in: sign in to your cloud account first',
    'err.auth.verifyFail': 'Verification failed, please retry later',
    'err.auth.badReq': 'Incomplete request parameters',
    'err.auth.noServer': 'No server configured: set the server address in Settings → Data first',
    'err.ba.INVALID_OTP': 'The code is invalid or has expired',
    'err.ba.INVALID_EMAIL_OR_PASSWORD': 'Invalid email or password',
    'err.ba.EMAIL_NOT_VERIFIED': 'Email not verified: a code has been sent — verify to continue',
    'err.ba.BANNED_USER': 'This account has been disabled, contact support',
    'err.ba.INVALID_EMAIL': 'Invalid email address',
    'err.ba.INVALID_PASSWORD': 'Incorrect password',
    'err.ba.MISSING_OR_NULL_ORIGIN': 'Request is missing an Origin header',
    'err.ba.VALIDATION_ERROR': 'Invalid input, please check and retry',
    'err.ba.PASSWORD_TOO_SHORT': 'Password must be at least 8 characters with letters and numbers',
    'err.ba.PASSWORD_TOO_LONG': 'Password is too long (128 characters max)',
    'err.ba.USER_ALREADY_EXISTS': 'This email is already registered',
    'err.ai.reqTimeout': 'AI request timed out ({0}s). Check the server address or retry later',
    'err.ai.timeoutGeneric': 'AI request timed out. Check the server address or retry later',
    'err.ai.idleTimeout': 'AI response timed out (no output for 60 seconds)',
    'err.ai.fail': 'AI request failed: {0}',
    'err.ai.http': 'AI request failed HTTP {0}: {1}',
    'err.ai.parseFail': 'Failed to parse AI response: {0}',
    'err.ai.empty': 'AI returned empty content',
    'err.ai.streamFail': 'AI stream read failed: {0}',
    'err.ai.notConfigured': 'AI service not configured (cloud account sign-in required)',
    'err.ai.needLogin': 'Sign in to use the AI assistant (User Center → Sign in)',
    'err.ai.needServer': 'The AI assistant requires a configured server (Settings → Data → Server)',
    'err.ai.modelsNeedLogin': 'Sign in to your cloud account to fetch the model list',
    'err.ai.badUrl': 'Invalid link',
    'err.ai.intranet': 'This link points to a local/intranet address and is blocked for security reasons',
    'err.ai.intranetRedir': 'This link redirects to a local/intranet address and is blocked for security reasons',
    'err.ai.fetchTimeout': 'Page fetch timed out ({0}s)',
    'err.ai.fetchFail': 'Page fetch failed: {0}',
    'err.ai.fetchHttp': 'Page fetch failed HTTP {0}',
    'err.ai.readTimeout': 'Page body read timed out ({0}s)',
    'err.ai.readFail': 'Page body read failed: {0}',
    'err.ai.notWeb': 'This link is not analyzable web content',
    'err.sync.badFormat': 'Invalid sync file format',
    'err.sync.stale': 'Cloud has a newer version — pull and merge first',
    'err.sync.davStale': 'Cloud backup was updated by another device — pull and merge before pushing',
    'err.sync.davUpFail': 'WebDAV upload failed: HTTP {0}',
    'err.sync.davDownFail': 'WebDAV download failed: HTTP {0}',
    'err.sync.davNone': 'No backup file on WebDAV yet',
    'err.sync.davBadJson': 'WebDAV backup file is not valid JSON',
    'err.sync.cloudNone': 'No backup data in the cloud yet',
    'err.sync.cloudUpFail': 'Account sync upload failed: HTTP {0}',
    'err.sync.cloudDownFail': 'Account sync download failed: HTTP {0}',
    'err.sync.cloudBadJson': 'Cloud backup data is not valid JSON',
    'err.sync.notOpen': 'Sync service is not available yet (not implemented on the server)',
    'err.sync.noDav': 'WebDAV address is not configured',
    'err.sync.noServer': 'No server configured (signed-out is pure local mode; use WebDAV or sign in for network sync)',
    'err.sync.noToken': 'Realtime sync is missing a server address or token',
    // Entitlement enforcement errors (CONTRACT §11.2): 403 SYNC_NOT_IN_PLAN / 413 CAPACITY_EXCEEDED (body carries used/limit)
    'err.ent.syncNotInPlan': 'Cloud sync is not in your plan — upgrade to Pro to unlock tab & read-later sync',
    'err.ent.capacity': 'This write would exceed cloud storage (about {0} of {1} after it) — clean up data or upgrade to Pro',
    'err.rl.notFound': 'Read-later item not found',
    'err.mcp.noResult': 'No JSON-RPC result in the SSE response',
    'err.page.loadFail': 'Page failed to load: ',
  },
};
export const errMsg = (code, ...args) => {
  const tpl = (ERR_STRINGS[_errLang] && ERR_STRINGS[_errLang][code])
    || (ERR_STRINGS.zh[code] || code);
  return tpl.replace(/\{(\d)\}/g, (m, i) => (args[Number(i)] != null ? String(args[Number(i)]) : m));
};

// 结构化 HTTP 错误：kind 供控制流（auth/notfound/conflict/http），status 供文案；
// 409/412 同时写 errcode 兼容既有消费方（409 先拉合并提示）
export function httpErr(status, message) {
  const err = new Error(message || `HTTP ${status}`);
  err.status = status;
  err.errcode = status;
  err.kind = (status === 401 || status === 403) ? 'auth'
    : status === 404 ? 'notfound'
    : (status === 409 || status === 412) ? 'conflict'
    : 'http';
  return err;
}
export const setErrLang = (lang) => { _errLang = lang === 'en' ? 'en' : 'zh'; };
