// 页面共享小工具（徽标映射 / 方案名缓存）：供 overview / users / orders 等页复用，避免循环依赖。
import { badge } from '../ui.js';
import { t } from '../i18n.js';

/** 订单/用户状态 → 徽标（键 = 服务端 status 字段，CONTRACT §10.3/§10.5） */
export function statusBadge(status) {
  const map = {
    paid: ['ok', 'c.st.paid'],
    pending: ['warn', 'c.st.pending'],
    closed: ['', 'c.st.closed'],
    expired: ['off', 'c.st.expiredOrder'],
    active: ['ok', 'c.st.active'],
    banned: ['off', 'c.st.banned'],
  };
  const [v, k] = map[status] ?? ['', ''];
  return badge(k ? t(k) : String(status ?? '—'), v);
}

/** 角色徽标（admin 高亮） */
export function roleBadge(role) {
  return role === 'admin' ? badge(t('c.role.admin'), 'acc') : badge(t('c.role.user'));
}

/** 支付渠道显示名（未知渠道原样） */
export function channelName(ch) {
  const map = { wechat: 'c.o.ch.wechat', alipay: 'c.o.ch.alipay' };
  return map[ch] ? t(map[ch]) : String(ch ?? '—');
}

/** 周期显示名 */
export function periodName(p) {
  return p === 'year' ? t('c.o.period.year') : p === 'month' ? t('c.o.period.month') : String(p ?? '—');
}
