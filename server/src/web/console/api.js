// 控制台请求封装：复用 common.js 的 fetch 封装（同源 cookie 会话），叠加控制台职责——
// 401（UNAUTHORIZED，会话缺失/过期）→ 统一跳 /login?next=<当前地址>（05 §1.1 D2 会话过期处理）；
// 403（ADMIN_REQUIRED，非管理员）→ 由调用方渲染 403 壳页（本模块只原样返回）。
import { api, errMsg } from '../common.js';
import { t } from './i18n.js';

/** 登录回跳地址：路径 + 查询 + hash（hash 路由深链登录后可恢复当前页） */
function loginNext() {
  return '/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
}

/** 会话过期跳转（替换当前历史，避免回退落在失效页） */
export function redirectToLogin() {
  location.replace(loginNext());
}

/** 带会话守卫的请求：r.status===401 时自动跳登录页；其余原样返回 */
export async function req(path, opts = {}) {
  const r = await api(path, opts);
  if (r.status === 401) redirectToLogin();
  return r;
}

/** v2 错误 message 提取（透传 common.js errMsg；兜底双语「请求失败」） */
export function failMsg(r) {
  return errMsg(r, t('c.common.reqFail'));
}

export { api, errMsg };
