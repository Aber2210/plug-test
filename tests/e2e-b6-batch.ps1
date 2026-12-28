# Moox E2E：B6 回收站/归档多选批量（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b6-batch.ps1 [-Port 9363]
# 流程: 无头 Edge -> 种子清单+回收站条目+归档清单 -> 回收站勾选批量还原（含墓碑清除）->
#       批量彻底删除（含确认对话框 + 墓碑记录）-> 归档批量取消归档 -> 归档批量入回收站。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9363
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET|CDP_ERR:|NO_|NO_MORE|NO_CARD)') { return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { return [pscustomobject]@{ __err = $s } } } }

function Invoke-CdpEval([int]$P, [string]$UrlMatch, [string]$Js, [int]$TimeoutSec = 25) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  # B26 SPA：视图 tab 是 moox.html#/view，无 hash 的主页最短——按 URL 长度升序取首个，避免歧义
  $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } | Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { return 'NO_TARGET' }
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ct = [System.Threading.CancellationToken]::None
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait()
  $req = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Js; awaitPromise = $true; returnByValue = $true; userGesture = $true } } | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
  $buf = New-Object byte[] 4194304
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $out = $null
  while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
    $ms = New-Object System.IO.MemoryStream; $slice = $false
    do {
      $seg = [ArraySegment[byte]]::new($buf)
      $task = $ws.ReceiveAsync($seg, $ct)
      while (-not $task.Wait(3000)) { if ($sw.Elapsed.TotalSeconds -gt $TimeoutSec) { $slice = $true; break } }   # 只等待同一 task：超时后重复发起 ReceiveAsync 会撞未完成接收
      if ($slice) { break }   # 超时逃逸：不得再访问未完成 task 的 .Result（会阻塞/抛错）
      if ($task.Result.Count -gt 0) { $ms.Write($buf, 0, $task.Result.Count) }
    } while (-not $task.Result.EndOfMessage)
    if ($slice) { continue }
    $msg = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
    try { $obj = $msg | ConvertFrom-Json } catch { continue }
    if ($obj.id -eq 1) { $out = $obj; break }
  }
  $ws.Dispose()
  if (-not $out) { return 'EVAL_TIMEOUT' }
  if ($out.result.exceptionDetails) { return 'PAGE_ERR: ' + $out.result.exceptionDetails.exception.description }
  return $out.result.result.value
}

$prof = Join-Path $env:TEMP ("moox-b6-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$ExtensionDir", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
$extId = $null
try {
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      $sw = $list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' } | Select-Object -First 1
      if ($sw) { $extId = ($sw.url -split '/')[2]; break }
    } catch {}
  }
  Check 'extension loaded' ($null -ne $extId) $extId
  $extBase = "chrome-extension://$extId"
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html" | Out-Null
  Start-Sleep -Seconds 2

  # 种子：主库 1 张清单 + 回收站 3 条（其中 2 条带墓碑）+ 归档 2 张
  $seed = @'
(async () => {
  const db = await new Promise((res,rej)=>{ const r=indexedDB.open('moox',1);
    r.onupgradeneeded=()=>{ const d=r.result; if(!d.objectStoreNames.contains('lists')){ const s=d.createObjectStore('lists',{keyPath:'_id'}); s.createIndex('urls','urls',{multiEntry:true}); s.createIndex('tags','tags',{multiEntry:true}); } };
    r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
  const mk=(t,u)=>({url:u,title:t,favIconUrl:'',pinned:false,muted:false});
  const live={_id:9000100,title:'Live',tabs:[mk('L1','https://l.example/1')],urls:['https://l.example/1'],tags:[],time:Date.now(),lock:false,star:false};
  await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(live); tx.oncomplete=res; });
  db.close();
  const tdb = await new Promise((res,rej)=>{ const r=indexedDB.open('moox-trash',1);
    r.onupgradeneeded=()=>{ const d=r.result; if(!d.objectStoreNames.contains('items')) d.createObjectStore('items',{keyPath:'_id'}); };
    r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
  const mkTrash=(id,title)=>({_id:String(id),data:{_id:id,title:title,tabs:[mk('x','https://x.example/'+id)],urls:['https://x.example/'+id],tags:[],time:Date.now()-5000,lock:false,star:false},trashedAt:Date.now()-1000});
  for (const e of [mkTrash(9100011,'T-A'),mkTrash(9100012,'T-B'),mkTrash(9100013,'T-C')]) await new Promise((res,rej)=>{ const tx=tdb.transaction('items','readwrite'); tx.objectStore('items').put(e); tx.oncomplete=res; });
  tdb.close();
  const main2 = await new Promise((res,rej)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const arch1={_id:9000201,title:'Arch-A',tabs:[],urls:[],tags:[],time:Date.now(),lock:false,star:false,archived:true};
  const arch2={_id:9000202,title:'Arch-B',tabs:[],urls:[],tags:[],time:Date.now(),lock:false,star:false,archived:true};
  for (const l of [arch1,arch2]) await new Promise((res,rej)=>{ const tx=main2.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  main2.close();
  await chrome.storage.local.set({ mxListTombstones: { '9100011': Date.now()-500, '9100012': Date.now()-500 } });
  setTimeout(()=>location.reload(),60);
  return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed data' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # ---- 回收站批量还原 ----
  Invoke-CdpEval $Port 'moox' "document.querySelector('.mx-sidenav button[data-view=trash]').click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 500
  $cnt = Invoke-CdpEval $Port 'moox' "document.querySelectorAll('.mx-trashcard').length"
  Check 'trash view shows 3 entries' ($cnt -eq 3) $cnt
  # 按标题选（不放 DOM 顺序：回收站渲染顺序不保证稳定，曾导致选中 T-B/T-C 而非 T-A/T-B）
  Invoke-CdpEval $Port 'moox' "(() => { const cards=Array.from(document.querySelectorAll('.mx-trashcard')); const pick=(t)=>{const c=cards.find(x=>(x.textContent||'').includes(t)); return c && c.querySelector('.mx-trashpick');}; ['T-A','T-B'].forEach(t=>{const el=pick(t); if(el) el.click();}); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 300
  $bar = Invoke-CdpEval $Port 'moox' "JSON.stringify({ hidden: document.getElementById('mx-trash-batchbar').hidden, label: document.getElementById('mx-trash-selcount').textContent })" | FromJson
  Check 'trash batch bar shows selected 2' (-not $bar.hidden -and $bar.label -like '*2*') ($bar | ConvertTo-Json -Compress)
  Invoke-CdpEval $Port 'moox' "Array.from(document.querySelectorAll('#mx-trash-batchbar button')).find(b => b.textContent.includes('还原所选') || b.textContent.toLowerCase().includes('restore')).click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 800
  $after = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const n = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').count(); g.onsuccess=()=>res(g.result); });
  const titles = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result.map(x=>x.title)); db.close(); });
  const t = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
  return JSON.stringify({ lists: n, titles: titles, tombs: Object.keys(t) });
})()
"@ | FromJson
  Check 'batch restore returns 2 to main db' ($after.lists -eq 5 -and $after.titles -contains 'T-A' -and $after.titles -contains 'T-B') ($after | ConvertTo-Json -Compress)
  Check 'batch restore clears their tombstones' ($after.tombs.Count -eq 0 -or (-not $after.tombs.includes('9100011') -and -not $after.tombs.includes('9100012'))) ($after.tombs -join ',')

  # ---- 回收站批量彻底删除（剩余 1 条：T-C；先再勾选）----
  Invoke-CdpEval $Port 'moox' "document.querySelector('.mx-trashpick').click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 300
  Invoke-CdpEval $Port 'moox' "Array.from(document.querySelectorAll('#mx-trash-batchbar button')).find(b => b.textContent.includes('彻底删除所选') || b.textContent.toLowerCase().includes('forever')).click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 500
  # 确认对话框：点确定（danger 主按钮）
  $dlg = Invoke-CdpEval $Port 'moox' "const ok=document.querySelector('.mx-dialog .kt-btn.danger'); if(ok){ok.click();'clicked'}else{'NO_DIALOG'}"
  Check 'purge confirm dialog clicked' ($dlg -eq 'clicked') $dlg
  Start-Sleep -Milliseconds 800
  $after2 = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const tdb = await new Promise((res)=>{ const r=indexedDB.open('moox-trash',1); r.onsuccess=()=>res(r.result); });
  const left = await new Promise((res)=>{ const tx=tdb.transaction('items','readonly'); const g=tx.objectStore('items').getAll(); g.onsuccess=()=>res(g.result.map(x=>x._id)); tdb.close(); });
  const t = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
  return JSON.stringify({ left: left, tombs: Object.keys(t) });
})()
"@ | FromJson
  Check 'batch purge empties selection from trash db' ($after2.left.Count -eq 0) ($after2.left -join ',')
  Check 'batch purge records tombstone 9100013' ($after2.tombs -contains '9100013') ($after2.tombs -join ',')

  # ---- B28：撤销窗口——点击 toast 撤销，条目与墓碑精确还原 ----
  $ud = Invoke-CdpEval $Port 'moox' "(() => { const b = document.querySelector('.kt-toast-action'); if (!b) return 'NO_ACTION'; b.click(); return 'undone'; })()"
  Check 'purge undo action clickable' ($ud -eq 'undone') $ud
  Start-Sleep -Milliseconds 800
  $afterU = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const tdb = await new Promise((res)=>{ const r=indexedDB.open('moox-trash',1); r.onsuccess=()=>res(r.result); });
  const left = await new Promise((res)=>{ const tx=tdb.transaction('items','readonly'); const g=tx.objectStore('items').getAll(); g.onsuccess=()=>res(g.result.map(x=>x._id)); tdb.close(); });
  const t = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
  return JSON.stringify({ left: left, tomb1313: t['9100013'] === undefined ? 'absent' : 'present' });
})()
"@ | FromJson
  Check 'undo restores purged entry + tombstone reverted' ($afterU.left -contains '9100013' -and $afterU.tomb1313 -eq 'absent') ($afterU | ConvertTo-Json -Compress)

  # ---- 归档批量取消归档 ----
  Invoke-CdpEval $Port 'moox' "document.querySelector('.mx-sidenav button[data-view=archived]').click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 500
  $acnt = Invoke-CdpEval $Port 'moox' "document.querySelectorAll('.mx-card').length"
  Check 'archived view shows 2 cards' ($acnt -eq 2) $acnt
  $apick = Invoke-CdpEval $Port 'moox' "document.querySelectorAll('.mx-archpick').length"
  Check 'archived cards have list-level checkboxes' ($apick -eq 2) $apick
  $pc = Invoke-CdpEval $Port 'moox' "(() => { const ap=Array.from(document.querySelectorAll('.mx-archpick')); ap.forEach(p=>{ if(!p.checked) p.click(); }); return 'picked:' + ap.length; })()"
  Check 'arch checkboxes picked' ($pc -eq 'picked:2') $pc
  Start-Sleep -Milliseconds 300
  $diag = Invoke-CdpEval $Port 'moox' "JSON.stringify({ boxHidden: document.getElementById('mx-arch-batch').hidden, label: (document.getElementById('mx-arch-selcount')||{}).textContent, btns: Array.from(document.querySelectorAll('#mx-arch-batch button')).map(b=>b.textContent) })"
  Write-Host ("  [diag] arch-batch: " + $diag)
  $uc = Invoke-CdpEval $Port 'moox' "const b=Array.from(document.querySelectorAll('#mx-arch-batch button')).find(x => x.textContent.includes('取消归档所选') || x.textContent.toLowerCase().includes('unarchive')); if(b){b.click();'clicked'}else{'NO_BTN'}"
  Check 'unarchive button clicked' ($uc -eq 'clicked') $uc
  Start-Sleep -Milliseconds 800
  $unarch = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  return JSON.stringify({ arch: rows.filter(x=>x.archived).length, liveTitles: rows.filter(x=>!x.archived).map(x=>x.title) });
})()
"@ | FromJson
  Check 'batch unarchive returns both to live' ($unarch.arch -eq 0 -and $unarch.liveTitles -contains 'Arch-A' -and $unarch.liveTitles -contains 'Arch-B') ($unarch | ConvertTo-Json -Compress)

  # ---- 归档批量入回收站：先重新归档两张，再批量入回收站 ----
  Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  for (const id of [9000201,9000202]) await new Promise((res)=>{ const tx=db.transaction('lists','readwrite'); const g=tx.objectStore('lists').get(id); g.onsuccess=()=>{ const l=g.result; l.archived=true; tx.objectStore('lists').put(l); }; tx.oncomplete=res; });
  db.close();
  location.reload();
  return 'rearchived';
})()
"@ | Out-Null
  Start-Sleep -Seconds 2
  Invoke-CdpEval $Port 'moox' "document.querySelector('.mx-sidenav button[data-view=archived]').click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 500
  $pc2 = Invoke-CdpEval $Port 'moox' "const ps=Array.from(document.querySelectorAll('.mx-archpick')); ps.forEach(p=>{ if(!p.checked) p.click(); }); 'picked:' + ps.length"
  Check 'arch checkboxes picked (round 2)' ($pc2 -eq 'picked:2') $pc2
  Start-Sleep -Milliseconds 300
  Invoke-CdpEval $Port 'moox' "Array.from(document.querySelectorAll('#mx-arch-batch button')).find(b => b.textContent.includes('移入回收站所选') || b.textContent.toLowerCase().includes('trash selected')).click(); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 500
  $dlg2 = Invoke-CdpEval $Port 'moox' "const ok=document.querySelector('.mx-dialog .kt-btn.danger'); if(ok){ok.click();'clicked'}else{'NO_DIALOG'}"
  Check 'trash-selected confirm dialog clicked' ($dlg2 -eq 'clicked') $dlg2
  Start-Sleep -Milliseconds 800
  $trashed = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  const tdb = await new Promise((res)=>{ const r=indexedDB.open('moox-trash',1); r.onsuccess=()=>res(r.result); });
  const tl = await new Promise((res)=>{ const tx=tdb.transaction('items','readonly'); const g=tx.objectStore('items').getAll(); g.onsuccess=()=>res(g.result.map(x=>x.data.title)); tdb.close(); });
  const t = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
  return JSON.stringify({ live: rows.length, trashTitles: tl, tombs: Object.keys(t) });
})()
"@ | FromJson
  Check 'batch trash moves both out of main db' ($trashed.live -eq 3) $trashed.live
  Check 'batch trash lands both in trash db' ($trashed.trashTitles -contains 'Arch-A' -and $trashed.trashTitles -contains 'Arch-B') ($trashed.trashTitles -join ',')
  Check 'batch trash records tombstones' ($trashed.tombs -contains '9000201' -and $trashed.tombs -contains '9000202') ($trashed.tombs -join ',')

  $mv = Invoke-CdpEval $Port 'moox' "chrome.runtime.getManifest().version"
  # 不钉死版本号：与仓库 manifest 比对（升版不再改测试）
  $mvExpected = (Get-Content (Join-Path $ExtensionDir 'manifest.json') -Raw | FromJson).version
  Check "manifest = $mvExpected" ($mv -eq $mvExpected) $mv
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

# @() 包裹：仅 1 条失败时 Where-Object 返回标量哈希表，其 .Count 是键数（3）而非失败数
$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b6-batch: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
