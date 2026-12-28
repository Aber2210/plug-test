# Moox E2E B35：v4.12.1 批次①修复回归（墓碑/下拉显示/同步调度/alarm 周期）
# 覆盖（对应 docs/代码审查与优化建议-v4.12.md 批次①）：
#   1) kt-autosync alarm 周期对存量用户升级为 5 分钟（P1-5）；
#   2) readlater.markRead 触发 30s 去抖自动同步（kt-autosync-once，P1-4）；
#   3) 「回收站自动清理」select 对数字默认值 30 正确回显（P1-2）；
#   4) trashAutoPurgeDays=0（关闭）回显为「关闭」而非回落 30 天（P1-2 的 || 回落缺陷）；
#   5) 消费清单最后一条 → 自动入回收站时写同步墓碑（P1-1）；
#   6) 撤销还原后墓碑清除、清单回主库（P1-1）。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b35-fixes.ps1 [-Port 0]（0=自动选空闲端口）
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 0
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
. "$PSScriptRoot\_harness.ps1"
function Get-FreePort {
  $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $l.Start()
  try { return ([System.Net.IPEndPoint]$l.LocalEndpoint).Port } finally { $l.Stop() }
}
if ($Port -le 0) { $Port = Get-FreePort }
# N-110：收敛型等待改为条件轮询；超时打印上下文诊断但不跳过原断言
function Wait-Cond([scriptblock]$Cond, [int]$TimeoutMs = 20000, [string]$What = '') {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  while ((Get-Date) -lt $deadline) {
    try { if (& $Cond) { return $true } } catch { }
    Start-Sleep -Milliseconds 200
  }
  $diag = ''
  try { $tl = @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3); $diag = ' targets=' + (($tl | ForEach-Object { $_.type + ':' + $_.url }) -join ' | ') } catch { $diag = ' targetsErr=' + $_.Exception.Message }
  try { $st = Invoke-CdpEval $Port $pageUrl "JSON.stringify({hash:location.hash,ready:document.readyState})" } catch { $st = '' }
  Write-Host ("WARN Wait-Cond timeout (" + $TimeoutMs + "ms) what=" + $What + " state=" + $st + $diag)
  return $false
}

$ctx = Start-ExtBrowser -ExtensionDir $ExtensionDir -Port $Port
Check 'extension loaded (SW target)' ($null -ne $ctx.ExtId) $ctx.ExtId
if (-not $ctx.ExtId) { throw 'extension not loaded' }
$extId = $ctx.ExtId
$pageUrl = Open-ExtPage -Ctx $ctx -Path 'moox.html'
[void](Wait-Cond -TimeoutMs 20000 -What 'initial moox page ready' -Cond {
  $r = Invoke-CdpEval $Port $pageUrl "document.readyState + ':' + location.hash"
  ($r -is [string]) -and $r.StartsWith('complete')
})
try {

  # ---- 1) 周期自动同步闹钟跟随开关（P2 SW-2 瘦身）：自动同步全关 → 无周期闹钟；
  #         开启任一通道 → 闹钟出现且周期 = 5 分钟（存量升级语义不变）----
  $alarms = Invoke-CdpEval $Port $pageUrl "new Promise(r=>chrome.alarms.getAll(a=>r(JSON.stringify(a.map(x=>({n:x.name,p:x.periodInMinutes}))))))"
  Check 'kt-autosync alarm cleared when auto-sync off' ($alarms -notlike '*"n":"kt-autosync"*') $alarms
  # SW 全局作用域禁止 import()：直接写 storage 触发 onChanged → manageAutosyncAlarm
  [void](Invoke-CdpEval $Port $pageUrl "(async () => { const got = await chrome.storage.local.get({ settings: {} }); const s = Object.assign({}, got.settings, { webdavAutoSync: 'on' }); await chrome.storage.local.set({ settings: s }); return 'on'; })()")
  [void](Wait-Cond -TimeoutMs 20000 -What 'kt-autosync 5m alarm scheduled' -Cond {
    $a = Invoke-CdpEval $Port $pageUrl "new Promise(r=>chrome.alarms.getAll(a=>r(JSON.stringify(a.map(x=>({n:x.name,p:x.periodInMinutes}))))))"
    $a -like '*"n":"kt-autosync","p":5*'
  })
  $alarms2 = Invoke-CdpEval $Port $pageUrl "new Promise(r=>chrome.alarms.getAll(a=>r(JSON.stringify(a.map(x=>({n:x.name,p:x.periodInMinutes}))))))"
  Check 'kt-autosync alarm created at 5 min when auto-sync on' ($alarms2 -like '*"n":"kt-autosync","p":5*') $alarms2

  # ---- 2) readlater.markRead 调度 30s 去抖自动同步（页面发消息 → SW 侧断言 alarm）----
  $jsHash = @'
location.hash = '#/home'; 'home'
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsHash)
  [void](Wait-Cond -TimeoutMs 20000 -What 'hash #/home rendered' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "location.hash === '#/home' && document.readyState === 'complete'"
    $r -eq $true
  })
  $jsMarkRead = @'
(async () => {
  await chrome.storage.local.set({ readlater: [{ id: 'b35-t1', url: 'https://example.com/rl', title: 'rl', addedAt: Date.now(), readAt: 0, tags: [], note: '', aiSummary: '' }] });
  const r = await new Promise(res => chrome.runtime.sendMessage({ type: 'readlater.markRead', data: { id: 'b35-t1', read: true } }, res));
  return JSON.stringify({ err: (r && r.errcode) ? r.errcode : 0 });
})()
'@
  $mr = Invoke-CdpEval $Port $pageUrl $jsMarkRead
  [void](Wait-Cond -TimeoutMs 15000 -What 'kt-autosync-once alarm present' -Cond {
    $a = Invoke-CdpEval $Port $pageUrl "new Promise(r=>chrome.alarms.getAll(a=>r(JSON.stringify(a.map(x=>x.name)))))"
    $a -like '*kt-autosync-once*'
  })
  $alarms2 = Invoke-CdpEval $Port $pageUrl "new Promise(r=>chrome.alarms.getAll(a=>r(JSON.stringify(a.map(x=>x.name)))))"
  Check 'readlater.markRead schedules kt-autosync-once' (($mr -like '*"err":0*') -and ($alarms2 -like '*kt-autosync-once*')) "msg=$mr alarms=$alarms2"

  # ---- 3) trashAutoPurgeDays 数字默认值 30 在 select 中正确回显 ----
  $jsToOpts = @'
location.hash = '#/options'; 'options'
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsToOpts)
  [void](Wait-Cond -TimeoutMs 20000 -What 'options settings nav rendered' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "document.querySelectorAll('.mx-settings aside a.item').length"
    ($r -as [int]) -gt 0
  })
  # 该下拉在「系统」分组：buildGeneral 只把激活分组的面板挂进 DOM，需先点击左侧「系统」项
  $jsOpenSystem = @'
(function () {
  const items = [...document.querySelectorAll('.mx-settings aside a.item')];
  const sys = items.find(a => a.textContent.indexOf('系统') >= 0) || items[1];
  if (!sys) return 'NO_ITEM';
  sys.click(); return 'ok';
})()
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsOpenSystem)
  [void](Wait-Cond -TimeoutMs 15000 -What 'purge select present after system click' -Cond {
    $sel = Invoke-CdpEval $Port $pageUrl "!!([...document.querySelectorAll('select')].find(s => !!s.querySelector('option[value='90']')))"
    $sel -eq $true
  })
  $jsSel = @'
(function () {
  const sel = [...document.querySelectorAll('select')].find(s => !!s.querySelector('option[value="90"]'));
  if (!sel) return 'NO_SELECT';
  return sel.selectedOptions[0] ? sel.selectedOptions[0].value : 'NONE';
})()
'@
  for ($k = 0; $k -lt 20; $k++) {
    $sel1 = Invoke-CdpEval $Port $pageUrl $jsSel
    if ($sel1 -ne 'NO_SELECT') { break }
    Start-Sleep -Milliseconds 500
  }
  Check 'trashAutoPurgeDays default 30 rendered as selected' ($sel1 -eq '30') $sel1

  # ---- 4) trashAutoPurgeDays=0（关闭）回显为关闭而非回落 30（|| 回落缺陷）----
  $jsPatch = @'
(async () => {
  // 全新 profile 的 settings 对象可能尚未落盘（默认值在 getSettings 读取时合并），直接写入补丁键
  const { settings } = await chrome.storage.local.get({ settings: {} });
  settings.trashAutoPurgeDays = 0;
  await chrome.storage.local.set({ settings });
  return 'patched';
})()
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsPatch)
  $jsReload = @'
location.reload(); 'reloading'
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsReload)
  [void](Wait-PageTarget $Port 15)
  [void](Wait-Cond -TimeoutMs 20000 -What 'reloaded moox page ready' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "document.readyState"
    $r -eq 'complete'
  })
  [void](Invoke-CdpEval $Port $pageUrl $jsToOpts)
  [void](Wait-Cond -TimeoutMs 20000 -What 'options nav after reload' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "document.querySelectorAll('.mx-settings aside a.item').length"
    ($r -as [int]) -gt 0
  })
  [void](Invoke-CdpEval $Port $pageUrl $jsOpenSystem)
  [void](Wait-Cond -TimeoutMs 20000 -What 'trashAutoPurgeDays select after reload' -Cond {
    $script:selTmp = Invoke-CdpEval $Port $pageUrl $jsSel
    $script:selTmp -ne 'NO_SELECT' -and $script:selTmp -ne 'EVAL_TIMEOUT' -and $script:selTmp -notlike 'PAGE_ERR*'
  })
  $sel2 = if ($script:selTmp) { $script:selTmp } else { Invoke-CdpEval $Port $pageUrl $jsSel }
  Check 'trashAutoPurgeDays=0 rendered as off (not fallback 30)' ($sel2 -eq '0') $sel2

  # ---- 5) 消费清单最后一条 → 自动入回收站 + 写墓碑 ----
  $jsToHome = @'
location.hash = '#/home'; 'home'
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsToHome)
  [void](Wait-Cond -TimeoutMs 15000 -What 'hash back to home' -Cond {
    (Invoke-CdpEval $Port $pageUrl "location.hash") -eq '#/home'
  })
  $jsSeed = @'
(async () => {
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open('moox');
  await new Promise((res, rej) => { const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').put({ _id: 1792000000001, title: 'consume-me', tabs: [{ url: 'https://example.com/one', title: 'one', pinned: false }], urls: ['https://example.com/one'], tags: [], time: Date.now(), lock: false, star: false }); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  db.close();
  await chrome.storage.local.remove('mxListTombstones');
  location.reload(); return 'seeded';
})()
'@
  $seed = Invoke-CdpEval $Port $pageUrl $jsSeed
  Check 'single-tab list seeded' ($seed -eq 'seeded') $seed
  [void](Wait-PageTarget $Port 15)
  [void](Wait-Cond -TimeoutMs 25000 -What 'seeded card rendered after reload' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "!!document.querySelector('.mx-card[data-id='1792000000001']')"
    $r -eq $true
  })
  $jsDel = @'
(async () => {
  const card = document.querySelector('.mx-card[data-id="1792000000001"]');
  const btn = card && card.querySelector('.mx-rops button[data-act="del"]');
  if (!btn) return 'NO_ROW';
  btn.click();
  const readTrash = () => new Promise((res) => { const r = indexedDB.open('moox-trash'); r.onsuccess = () => { const db = r.result; const tx = db.transaction('items', 'readonly'); const rq = tx.objectStore('items').getAll(); rq.onsuccess = () => { db.close(); res(rq.result || []); }; rq.onerror = () => { db.close(); res([]); }; }; r.onerror = () => res([]); });
  let t = { mxListTombstones: {} }, trashOpen = [];
  for (let i = 0; i < 30; i++) {
    t = await chrome.storage.local.get({ mxListTombstones: {} });
    trashOpen = await readTrash();
    if (Object.keys(t.mxListTombstones || {}).includes('1792000000001') && trashOpen.some(e => String(e._id) === '1792000000001')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  return JSON.stringify({ tombs: Object.keys(t.mxListTombstones || {}), trashIds: trashOpen.map(e => String(e._id)) });
})()
'@
  $del = Invoke-CdpEval $Port $pageUrl $jsDel
  $delOk = ($del -like '*1792000000001*') -and ($del -notlike 'NO_*') -and ($del -notlike 'PAGE_ERR*')
  Check 'consume last tab -> auto-trash writes tombstone' $delOk $del

  # ---- 6) 撤销 → 墓碑清除 + 清单回主库 ----
  $jsUndo = @'
(async () => {
  const ub = document.querySelector('.kt-toast .kt-toast-action');
  if (!ub) return 'NO_TOAST';
  ub.click();
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  let t = { mxListTombstones: {} }, all = [];
  for (let i = 0; i < 30; i++) {
    t = await chrome.storage.local.get({ mxListTombstones: {} });
    const db = await open('moox');
    all = await new Promise((res) => { const tx = db.transaction('lists', 'readonly'); const rq = tx.objectStore('lists').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => res([]); }); db.close();
    if (!Object.keys(t.mxListTombstones || {}).includes('1792000000001') && all.some(l => String(l._id) === '1792000000001')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  return JSON.stringify({ tombs: Object.keys(t.mxListTombstones || {}), hasList: all.some(l => String(l._id) === '1792000000001') });
})()
'@
  $undo = Invoke-CdpEval $Port $pageUrl $jsUndo
  $undoOk = (($undo -notlike '*1792000000001*') -and ($undo -like '*"hasList":true*'))
  Check 'undo clears tombstone and restores list' $undoOk $undo

  # ---- 7) nextListId 同毫秒唯一 + normalizeListId 归一（P2-1）----
  $ids = Invoke-CdpEval $Port $pageUrl "((async () => {
    const m = await import(chrome.runtime.getURL('js/common.js'));
    const set = new Set();
    for (let i = 0; i < 1000; i++) set.add(m.nextListId());
    return JSON.stringify({ unique: set.size === 1000,
      numPass: m.normalizeListId(42) === 42,
      strPass: m.normalizeListId('1700000000123') === 1700000000123,
      freshIsNum: typeof m.normalizeListId('abc-x') === 'number' });
  })())" | ConvertFrom-Json
  Check 'nextListId unique x1000 + normalizeListId passthrough' ($ids.unique -and $ids.numPass -and $ids.strPass -and $ids.freshIsNum) ($ids | ConvertTo-Json -Compress)

  # ---- 8) 批量移动搬空非锁定源清单 → 自动入回收站（含墓碑，P2-11）----
  $jsSeed2 = @'
(async () => {
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open('moox');
  const put = (rec) => new Promise((res, rej) => { const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').put(rec); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  await put({ _id: 1792000000010, title: 'move-src', tabs: [{ url: 'https://example.com/s1', title: 's1', pinned: false }, { url: 'https://example.com/s2', title: 's2', pinned: false }], urls: ['https://example.com/s1', 'https://example.com/s2'], tags: [], time: Date.now(), lock: false, star: false });
  await put({ _id: 1792000000011, title: 'move-dst', tabs: [{ url: 'https://example.com/d1', title: 'd1', pinned: false }], urls: ['https://example.com/d1'], tags: [], time: Date.now(), lock: false, star: false });
  db.close();
  await chrome.storage.local.remove('mxListTombstones');
  location.reload(); return 'seeded2';
})()
'@
  $seed2 = Invoke-CdpEval $Port $pageUrl $jsSeed2
  Check 'batch-move fixture seeded' ($seed2 -eq 'seeded2') $seed2
  [void](Wait-PageTarget $Port 15)
  [void](Wait-Cond -TimeoutMs 25000 -What 'seeded2 card rendered after reload' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "!!document.querySelector('.mx-card[data-id='1792000000010']')"
    $r -eq $true
  })
  [void](Invoke-CdpEval $Port $pageUrl "(() => { if (location.hash !== '' && location.hash !== '#/') { location.hash = ''; } return 'hash'; })()")
  [void](Wait-Cond -TimeoutMs 15000 -What 'batch move cards rendered' -Cond {
    $r = Invoke-CdpEval $Port $pageUrl "!!document.querySelector('.mx-card[data-id='1792000000010'] .mx-pick')"
    $r -eq $true
  })
  $bmAct = Invoke-CdpEval $Port $pageUrl "(() => { const card = Array.from(document.querySelectorAll('.mx-card')).find(c => String(c.getAttribute('data-id')) === '1792000000010'); if (!card) return 'NO_SRC_CARD'; card.querySelectorAll('.mx-pick').forEach(p => { if (!p.checked) p.click(); }); return 'picked'; })()"
  for ($k = 0; $k -lt 20; $k++) {
    $bmReady = Invoke-CdpEval $Port $pageUrl "(() => { const sel = document.getElementById('mx-batch-target'); const bar = document.getElementById('mx-batch-actions'); return (sel && bar && !bar.classList.contains('hidden') && Array.from(sel.options).some(o => o.value === '1792000000011')) ? 'ready' : 'wait'; })()"
    if ($bmReady -eq 'ready') { break }
    Start-Sleep -Milliseconds 500
  }
  $bmClick = Invoke-CdpEval $Port $pageUrl "(() => { const sel = document.getElementById('mx-batch-target'); const moveBtn = document.querySelector('#mx-batch-actions button'); if (!sel || !moveBtn) return 'NO_TARGET_SEL'; sel.value = '1792000000011'; if (sel.value !== '1792000000011') return 'BAD_SEL:' + sel.value; moveBtn.click(); return 'moved'; })()"
  $jsBmRead = @'
(async () => {
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open('moox');
  const all = await new Promise((res) => { const tx = db.transaction('lists', 'readonly'); const rq = tx.objectStore('lists').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => res([]); }); db.close();
  const trashOpen = await new Promise((res) => { const r = indexedDB.open('moox-trash'); r.onsuccess = () => { const d = r.result; const tx = d.transaction('items', 'readonly'); const rq = tx.objectStore('items').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => res([]); }; });
  const t = await chrome.storage.local.get({ mxListTombstones: {} });
  const dst = all.find(l => String(l._id) === '1792000000011');
  return JSON.stringify({ srcGone: !all.some(l => String(l._id) === '1792000000010'),
    dstTabs: dst ? dst.tabs.length : -1,
    trashed: trashOpen.some(e => String(e._id) === '1792000000010'),
    tomb: Object.keys(t.mxListTombstones || {}).includes('1792000000010') });
})()
'@
  for ($k = 0; $k -lt 20; $k++) {
    Start-Sleep -Milliseconds 700
    $bm = Invoke-CdpEval $Port $pageUrl $jsBmRead
    if ($bm -like '*"srcGone":true*') { break }
  }
  $bmOk = ($bmAct -eq 'picked' -and $bmClick -eq 'moved') -and ($bm -like '*"srcGone":true*') -and ($bm -like '*"dstTabs":3*') -and ($bm -like '*"trashed":true*') -and ($bm -like '*"tomb":true*')
  Check 'batchMove emptying source list auto-trashes with tombstone' $bmOk ("acts=" + $bmAct + '/' + $bmReady + '/' + $bmClick + ' ' + $bm)
}
finally {
  Stop-ExtBrowser -Ctx $ctx
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
    Where-Object { $ctx.Profile -and $_.CommandLine -like ("*" + $ctx.Profile + "*") } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("---- B35 summary: " + ($results.Count - $failed.Count) + "/" + $results.Count + " passed ----")
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
