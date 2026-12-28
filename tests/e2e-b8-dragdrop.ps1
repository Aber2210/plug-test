# Moox E2E：B8 主页多选批量拖拽（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b8-dragdrop.ps1 [-Port 9369]
# 流程: 无头 Edge -> 种子 2 清单 -> 勾选清单 A 的 2 行 -> 整组拖拽到清单 B（合成 DragEvent）->
#       校验跨清单移动与选择清空 -> 同清单批量排序。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9369
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET|DRAG_ERR:)') { return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { return [pscustomobject]@{ __err = $s } } } }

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

$prof = Join-Path $env:TEMP ("moox-b8-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$ExtensionDir", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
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
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html" | Out-Null
  Start-Sleep -Seconds 2

  $seed = @'
(async () => {
  const db = await new Promise((res,rej)=>{ const r=indexedDB.open('moox',1);
    r.onupgradeneeded=()=>{ const d=r.result; if(!d.objectStoreNames.contains('lists')){ const s=d.createObjectStore('lists',{keyPath:'_id'}); s.createIndex('urls','urls',{multiEntry:true}); s.createIndex('tags','tags',{multiEntry:true}); } };
    r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
  const mk=(t,u)=>({url:u,title:t,favIconUrl:'',pinned:false,muted:false});
  const A={_id:9300001,title:'DragSrc',tabs:[mk('S1','https://s.example/1'),mk('S2','https://s.example/2'),mk('S3','https://s.example/3'),mk('S4','https://s.example/4')],urls:['https://s.example/1','https://s.example/2','https://s.example/3','https://s.example/4'],tags:[],time:Date.now()-10000,lock:false,star:false};
  const B={_id:9300002,title:'DragDst',tabs:[mk('D1','https://d.example/1')],urls:['https://d.example/1'],tags:[],time:Date.now()-9000,lock:false,star:false};
  for (const l of [A,B]) await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed data' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # 勾选 DragSrc 的第 1、2 行（S1、S2），整组拖拽到 DragDst 卡片
  $pickRes = ''
  for ($k = 0; $k -lt 30; $k++) {
    $pickRes = Invoke-CdpEval $Port 'moox' "(() => { const card = Array.from(document.querySelectorAll('.mx-card')).find(c => c.getAttribute('data-id') === '9300001'); if (!card) return 'NO_CARD'; const ps = card.querySelectorAll('.mx-pick'); if (ps.length < 2) return 'NO_PICK'; ps[0].click(); ps[1].click(); return 'picked'; })()"
    if ($pickRes -eq 'picked') { break }
    Start-Sleep -Milliseconds 500
  }
  Start-Sleep -Milliseconds 300

  $drag = Invoke-CdpEval $Port 'moox' @'
(async () => {
  try {
    const src = document.querySelector(".mx-card[data-id='9300001'] .mx-tabrow");
    const dst = document.querySelector(".mx-card[data-id='9300002']");
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    for (let i = 0; i < 3; i++) dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise(r => setTimeout(r, 700));
    const db = await new Promise((res) => { const r2 = indexedDB.open('moox', 1); r2.onsuccess = () => res(r2.result); });
    const rows = await new Promise((res) => { const tx = db.transaction('lists', 'readonly'); const g = tx.objectStore('lists').getAll(); g.onsuccess = () => res(g.result); db.close(); });
    const A = rows.find(x => x._id === 9300001), B = rows.find(x => x._id === 9300002);
    return JSON.stringify({ a: A.tabs.map(t => t.title), b: B.tabs.map(t => t.title) });
  } catch (e) { return 'DRAG_ERR: ' + (e && e.message || String(e)); }
})()
'@
  $d = $drag | FromJson
  $dragOk = ($pickRes -eq 'picked' -and $null -ne $d -and $d.a -and $d.b)
  if ($dragOk) {
    Check 'batch drag moves S1,S2 to dst (order kept)' (($d.a -join ',') -eq 'S3,S4' -and ($d.b -join ',') -eq 'D1,S1,S2') ("pick=" + $pickRes + " a=" + ($d.a -join ',') + " b=" + ($d.b -join ','))
  } else {
    Check 'batch drag moves S1,S2 to dst (order kept)' $false ("pick=" + $pickRes + " raw=" + "$drag")
  }
  $sel = Invoke-CdpEval $Port 'moox' "JSON.stringify({ barHidden: document.getElementById('mx-batchbar').hidden, checked: document.querySelectorAll('.mx-pick:checked').length })" | FromJson
  Check 'selection cleared after batch drop' ($null -ne $sel -and $sel.barHidden -eq $true -and $sel.checked -eq 0) ($sel | ConvertTo-Json -Compress)

  # 同清单批量排序：DragDst 现为 [D1,S1,S2,S3,S4]；勾选 S1、S2（第 2、3 行）拖回卡片（无行 marker → 落到末尾）
  Invoke-CdpEval $Port 'moox' "(() => { const card = document.querySelector(`".mx-card[data-id='9300002']`"); const ps = card.querySelectorAll('.mx-pick'); ps[1].click(); ps[2].click(); return 'picked'; })()" | Out-Null
  Start-Sleep -Milliseconds 300

  $drag2 = Invoke-CdpEval $Port 'moox' @'
(async () => {
  try {
    const card = document.querySelector(".mx-card[data-id='9300002']");
    const src = card.querySelectorAll('.mx-tabrow')[1];
    const row0 = card.querySelectorAll('.mx-tabrow')[0];
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    for (let i = 0; i < 3; i++) {
      const rect = row0.getBoundingClientRect();
      const ev = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      Object.defineProperty(ev, 'clientY', { value: rect.top + 2 });
      row0.dispatchEvent(ev);
    }
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 30)));  // 等 rAF 绘制 drop marker
    const rect2 = row0.getBoundingClientRect();
    const evd = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    Object.defineProperty(evd, 'clientY', { value: rect2.top + 2 });
    row0.dispatchEvent(evd);
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise(r => setTimeout(r, 700));
    const db = await new Promise((res) => { const r2 = indexedDB.open('moox', 1); r2.onsuccess = () => res(r2.result); });
    const B = await new Promise((res) => { const tx = db.transaction('lists', 'readonly'); const g = tx.objectStore('lists').get(9300002); g.onsuccess = () => res(g.result); db.close(); });
    return JSON.stringify({ b: B.tabs.map(t => t.title) });
  } catch (e) { return 'DRAG_ERR: ' + (e && e.message || String(e)); }
})()
'@
  $d2 = $drag2 | FromJson
  if ($null -ne $d2 -and $d2.b) {
    Check 'same-list batch reorder above D1' (($d2.b -join ',') -eq 'S1,S2,D1') (($d2.b -join ','))
  } else {
    Check 'same-list batch reorder above D1' $false ("raw=" + "$drag2")
  }
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b8-dragdrop: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
