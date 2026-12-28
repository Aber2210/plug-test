# -*- coding: utf-8 -*-
import io

# ---- options.js：整段替换 verBtn/verBox 区域为平铺实现 ----
p = 'js/options.js'
s = io.open(p, encoding='utf-8').read()
start = s.find('  // 云端历史版本：仅远程模式展示')
end_marker = '  acctSub.append(acctCtrl);'
end = s.find(end_marker)
assert start > 0 and end > start, 'options region not found'
end += len(end_marker)
flat = """  // 云端历史版本：仅远程模式展示；「恢复缺失清单」按 _id 只补缺并清墓碑（非覆盖式回滚）
  const verBox = el('div', {});
  const verBtn = el('button', { class: 'kt-btn', onclick: () => renderCloudVersions(verBox, settings) }, t('opts.viewVersions'));
  acctCtrl.append(el('div', { class: 'kt-field', style: 'margin-top:1rem' },
    el('label', {}, t('opts.cloudVersions')), el('div', { class: 'kt-row' }, verBtn)), verBox);
  acctSub.append(acctCtrl);"""
s = s[:start] + flat + s[end:]

# 模块级平铺函数：renderCloudVersions + recoverMissingLists 前置声明
helper = """// 云端历史版本列表（R20/B2）：平铺构建，避免深层括号嵌套
async function renderCloudVersions(verBox, settings) {
  verBox.innerHTML = '';
  const session = unwrap(await sendMsg('auth.session'));
  if (!session) throw new Error(t('opts.notLogged'));
  const res = await fetch(settings.accountServer.replace(/\\/$/, '') + '/api/sync/versions',
    { headers: { Authorization: 'Bearer ' + session.token } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const { versions } = await res.json();
  if (!versions.length) {
    verBox.append(el('p', { class: 'kt-hint' }, t('opts.noVersions')));
    return;
  }
  for (const v of versions) {
    const row = el('div', { class: 'kt-row', style: 'align-items:center;margin:.3rem 0' });
    const size = Math.max(1, Math.round((v.bytes || 0) / 1024)) + ' KB';
    const label = el('span', { class: 'kt-hint', style: 'flex:1' }, 'v' + v.version + ' · ' + fmtTime(v.created_at) + ' · ' + size);
    const btn = el('button', { class: 'kt-btn' }, t('opts.versionRecover'));
    btn.addEventListener('click', async () => {
      try {
        const session2 = unwrap(await sendMsg('auth.session'));
        const res2 = await fetch(settings.accountServer.replace(/\\/$/, '') + '/api/sync/version/' + v.version,
          { headers: { Authorization: 'Bearer ' + session2.token } });
        if (!res2.ok) throw new Error('HTTP ' + res2.status);
        const n = await recoverMissingLists(await res2.json());
        toast(n ? t('opts.recoveredN', n) : t('opts.noMissing'), n ? 'ok' : 'info');
      } catch (e) { toast(t('common.fail', e.message), 'error'); }
    });
    row.append(label, btn);
    verBox.append(row);
  }
}

// 从云端历史快照恢复本机缺失的清单（不做覆盖式回滚：按 _id 只补缺，清对应墓碑）
async function recoverMissingLists(snapshot) {
  const lists = (snapshot && Array.isArray(snapshot.lists)) ? snapshot.lists : [];
  const local = await dbGetAll();
  const have = new Set(local.map((l) => String(l._id)));
  const { mxListTombstones: tombs = {} } = await storageGet({ mxListTombstones: {} });
  let n = 0;
  for (const l of lists) {
    if (!l || l._id === undefined || have.has(String(l._id))) continue;
    const rec = Object.assign({}, l);
    if (typeof rec._id !== 'number') {
      const parsed = parseInt(rec._id, 10);
      rec._id = Number.isFinite(parsed) && String(parsed) === String(rec._id).trim() ? parsed : Date.now() + n;
    }
    rec.tabs = (rec.tabs || []).filter((tb) => tb && /^https?:/i.test(tb.url || ''));
    rec.urls = rec.tabs.map((tb) => tb.url);
    if (!rec.tabs.length && !rec.title) continue;
    await dbPut(rec);
    delete tombs[String(rec._id)];
    n++;
  }
  if (n) await storageSet({ mxListTombstones: tombs });
  return n;
}

// ---------------- 页面组装 ----------------"""

# 删除旧 recoverMissingLists（若在），并把 页面组装 标记替换为 helper
old_recover_start = s.find('// 从云端历史快照恢复本机缺失的清单')
if old_recover_start > 0:
    old_recover_end = s.find('// ---------------- 页面组装 ----------------', old_recover_start)
    assert old_recover_end > old_recover_start
    s = s[:old_recover_start] + s[old_recover_end:]
s = s.replace('// ---------------- 页面组装 ----------------', helper, 1)
io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('options.js flattened (v3)')

# ---- account.js：整段替换 for 循环 + revokeOthers 为平铺实现 ----
p = 'js/account.js'
s = io.open(p, encoding='utf-8').read()
start = s.find("        for (const ses of sessions) {")
end_marker = "          } }, t('acct.revokeOthers')));"
end = s.find(end_marker)
assert start > 0 and end > start, 'account region not found'
end += len(end_marker)
flat = """        for (const ses of sessions) {
          const row = el('div', { class: 'kt-row', style: 'align-items:center;margin:.3rem 0' });
          const label = el('span', { class: 'kt-hint', style: 'flex:1' },
            ses.id + ' · ' + fmtTime(ses.last_used) + (ses.current ? ' · ' + t('acct.sessionNow') : ''));
          row.append(label);
          if (!ses.current) {
            const revokeBtn = el('button', { class: 'kt-btn danger' }, t('acct.revoke'));
            revokeBtn.addEventListener('click', async () => {
              try {
                const r = unwrap(await sendMsg('auth.revokeSession', { hash: ses.id }));
                toast(t('acct.revoked', r.revoked), 'ok');
                refreshSessions();
              } catch (e) { toast(t('common.fail', e.message), 'error'); }
            });
            row.append(revokeBtn);
          }
          sessBox.append(row);
        }
        sessBox.append(el('p', { class: 'kt-hint' }, t('acct.sessionsHint')));
        if (sessions.length > 1) {
          const revokeAllBtn = el('button', { class: 'kt-btn danger' }, t('acct.revokeOthers'));
          revokeAllBtn.addEventListener('click', async () => {
            try {
              const r = unwrap(await sendMsg('auth.revokeSession', {}));
              toast(t('acct.revoked', r.revoked), 'ok');
              refreshSessions();
            } catch (e) { toast(t('common.fail', e.message), 'error'); }
          });
          sessBox.append(revokeAllBtn);
        }"""
s = s[:start] + flat + s[end:]
io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('account.js flattened (v3)')
