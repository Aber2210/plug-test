//client-core: 会话记录底层读取（叶子模块，P-117 破环用）。
//零 js/* 依赖：通过参数注入 storageGet 与 decryptSecret，避免 client-core → js/common.js 反向依赖。
//js/auth.js 与 js/common.js（getAccountSession/getActiveAi）共用同一实现，保证信封解密口径一致。
'use strict';

export const SESSION_STORAGE_KEY = 'kt_session';

// 构造 getSession 读取函数：返回 { email, token(已解密明文), loginAt, mode } | null。
// 每次调用生成副本（浅拷贝），避免 decryptSecret 改写 chrome.storage 返回缓存对象上的字段。
export function createSessionGetter({ storageGet, decryptSecret } = {}) {
  if (typeof storageGet !== 'function') throw new TypeError('storageGet required');
  return async function getSessionFromStore() {
    const r = await storageGet({ [SESSION_STORAGE_KEY]: null });
    const rec = r && r[SESSION_STORAGE_KEY] != null ? r[SESSION_STORAGE_KEY] : null;
    const session = rec ? Object.assign({}, rec) : null;
    if (session && session.token && typeof decryptSecret === 'function') {
      session.token = await decryptSecret(session.token);
    }
    return session;
  };
}
