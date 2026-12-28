// Netscape 书签文件互操作：清单 ↔ 通用书签 HTML（可与任意浏览器互换）。
// 导出：每个清单 = 一个书签文件夹；导入：每个顶层文件夹 = 一张清单（嵌套路径用 " / " 拼接）。
// 注意：导入结果一律再走 options 导入管道的轻校验（http(s) 过滤 + 数字 _id 归一）。
import { nextListId } from './common.js';

export function exportNetscapeHtml(lists, { rootTitle = 'Moox Bookmarks' } = {}) {
  const esc = (s) => String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const now = Math.floor(Date.now() / 1000);
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>' + esc(rootTitle) + '</TITLE>',
    '<H1>' + esc(rootTitle) + '</H1>',
    '<DL><p>',
  ];
  for (const l of lists || []) {
    if (!l || !Array.isArray(l.tabs) || !l.tabs.length) continue;
    const t = Math.floor((l.time || Date.now()) / 1000);
    lines.push('    <DT><H3 ADD_DATE="' + t + '" LAST_MODIFIED="' + t + '">' +
      esc(l.title || 'Untitled') + '</H3>');
    lines.push('    <DL><p>');
    for (const tab of l.tabs) {
      if (!tab || !/^https?:/i.test(tab.url || '')) continue;
      lines.push('        <DT><A HREF="' + esc(tab.url) + '" ADD_DATE="' + t + '">' +
        esc(tab.title || tab.url) + '</A>');
    }
    lines.push('    </DL><p>');
  }
  lines.push('</DL><p>');
  return lines.join('\n');
}

export function parseNetscapeHtml(html, defaultFolderName = 'Bookmarks') {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const out = [];
  const mkList = (title) => {
    let l = out.find((x) => x.title === title);
    if (!l) {
      // 书签文件没有 _id：分配数字 _id（nextListId 同毫秒唯一；导入管道的硬约束，见技术说明 §二.5）
      l = { _id: nextListId(), title, tabs: [], time: Date.now() };
      out.push(l);
    }
    return l;
  };
  const walk = (dl, folderPath) => {
    for (const dt of Array.from(dl.children).filter((e) => e.tagName === 'DT')) {
      const h3 = Array.from(dt.children).find((e) => e.tagName === 'H3');
      const a = Array.from(dt.children).find((e) => e.tagName === 'A');
      const subDl = Array.from(dt.children).find((e) => e.tagName === 'DL');
      if (h3 && subDl) {
        const title = folderPath ? folderPath + ' / ' + h3.textContent.trim() : h3.textContent.trim();
        walk(subDl, title);
      } else if (a) {
        const url = a.getAttribute('href') || '';
        if (!/^https?:/i.test(url)) continue;
        const l = mkList(folderPath || defaultFolderName);
        const add = parseInt(a.getAttribute('add_date') || '0', 10);
        // 首个书签的 add_date 作为清单时间（此前用 l.time === Date.now() 判断“尚未被覆盖”，
        // 跨毫秒即失效且覆盖真实创建时间——v4.16.1 待办 P2）
        if (!l.tabs.length && add > 0) l.time = add * 1000;
        l.tabs.push({ url, title: a.textContent.trim() || url, favIconUrl: '', pinned: false, muted: false });
      }
    }
  };
  const top = doc.querySelector('dl');
  if (top) walk(top, '');
  return out.filter((l) => l.tabs.length);
}
