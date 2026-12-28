/** 本地日期键 YYYY-MM-DD（与旧服务 today() 同口径；me.ts / quota / admin 共用） */
export function localToday(now = Date.now()): string {
  const d = new Date(now);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}
