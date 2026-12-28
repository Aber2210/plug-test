# Moox E2E：B16 跨清单重复检测与清理（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b16-dup.ps1 [-Port 9389]
# 流程: 无头 Edge -> 种子 3 清单（跨清单重复 URL 两组）-> 点 🔁 -> 断言报告卡 ->
#       保留最早（最早清单保留、其余移除）-> 全部移除 -> 数据校验。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9389
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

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

$prof = Join-Path $env:TEMP ("moox-b16-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  const now = Date.now();
  const A={_id:9500001,title:'Earliest',tabs:[mk('MDN','https://mdn.example/x'),mk('Unique-A','https://a.example/1')],urls:['https://mdn.example/x','https://a.example/1'],tags:[],time:now-30000,lock:false,star:false};
  const B={_id:9500002,title:'Middle',tabs:[mk('MDN copy','https://mdn.example/x'),mk('HN','https://news.example/y')],urls:['https://mdn.example/x','https://news.example/y'],tags:[],time:now-20000,lock:false,star:false};
  const C={_id:9500003,title:'Newest',tabs:[mk('MDN again','https://mdn.example/x'),mk('Repo','https://git.example/z')],urls:['https://mdn.example/x','https://git.example/z'],tags:[],time:now-10000,lock:false,star:false};
  for (const l of [A,B,C]) await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed 3 lists with dup URL' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # 点 🔁 扫描
  Invoke-CdpEval $Port 'moox' "(() => { const b = Array.from(document.querySelectorAll('.mx-toolbar button')).find(x => x.textContent.includes('🔁')); b.click(); return 'scanned'; })()" | Out-Null
  Start-Sleep -Milliseconds 600
  $rep = Invoke-CdpEval $Port 'moox' "(() => { const c = document.getElementById('mx-dupcard'); if (!c) return 'NO_CARD'; const h = c.querySelector('h3').textContent; const rows = c.querySelectorAll('.kt-btn').length; return JSON.stringify({ head: h, rows: rows }); })()" | ConvertFrom-Json
  Check 'dup report card renders 1 group' ($rep.head -like '*1*' -and $rep.rows -ge 3) ($rep | ConvertTo-Json -Compress)

  # 保留最早：Earliest 保留 MDN，Middle/Newest 移除
  $ck1 = Invoke-CdpEval $Port 'moox' "(() => { try { const c = document.getElementById('mx-dupcard'); const b = Array.from(c.querySelectorAll('.kt-btn')).find(x => (x.textContent.includes('保留最早') && x.textContent !== '全部保留最早') || x.textContent.toLowerCase() === 'keep earliest'); if (!b) return 'NO_BTN'; b.click(); return 'clicked'; } catch (e) { return 'ERR: ' + e.message; } })()"
  Check 'keep-earliest button clicked' ($ck1 -eq 'clicked') $ck1
  Start-Sleep -Milliseconds 800
  $after1 = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  const q = (id) => rows.find(x => x._id === id);
  return JSON.stringify({ a: q(9500001).tabs.map(t=>t.url), b: q(9500002).tabs.map(t=>t.url), c: q(9500003).tabs.map(t=>t.url) });
})()
"@ | ConvertFrom-Json
  Check 'keep earliest: only Earliest keeps MDN' (($after1.a -join ',') -eq 'https://mdn.example/x,https://a.example/1' -and -not ($after1.b -contains 'https://mdn.example/x') -and -not ($after1.c -contains 'https://mdn.example/x')) ("a=" + ($after1.a -join ',') + " b=" + ($after1.b -join ',') + " c=" + ($after1.c -join ','))

  # 制造新重复后「全部移除」：往 B、C 再加同一 URL
  Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  for (const id of [9500002, 9500003]) await new Promise((res)=>{ const tx=db.transaction('lists','readwrite'); const g=tx.objectStore('lists').get(id); g.onsuccess=()=>{ const l=g.result; l.tabs.push({url:'https://dup.example/w',title:'Dup Tab',favIconUrl:'',pinned:false,muted:false}); l.urls=l.tabs.map(t=>t.url); tx.objectStore('lists').put(l); }; tx.oncomplete=res; });
  db.close(); location.reload(); return 'reseeded';
})()
"@ | Out-Null
  Start-Sleep -Seconds 2
  Invoke-CdpEval $Port 'moox' "(() => { const b = Array.from(document.querySelectorAll('.mx-toolbar button')).find(x => x.textContent.includes('🔁')); b.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 600
  $ck2 = Invoke-CdpEval $Port 'moox' "(() => { try { const c = document.getElementById('mx-dupcard'); if (!c) return 'NO_CARD'; const b = Array.from(c.querySelectorAll('.kt-btn')).find(x => x.textContent.includes('全部移除') || x.textContent.toLowerCase() === 'remove all'); if (!b) return 'NO_BTN'; b.click(); return 'clicked'; } catch (e) { return 'ERR: ' + e.message; } })()"
  Check 'remove-all button clicked' ($ck2 -eq 'clicked') $ck2
  Start-Sleep -Milliseconds 800
  $after2 = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  const hits = rows.filter(l => (l.tabs||[]).some(t => t.url === 'https://dup.example/w')).length;
  const cardGone = !document.getElementById('mx-dupcard');
  return JSON.stringify({ hits: hits, cardGone: cardGone });
})()
"@ | ConvertFrom-Json
  Check 'remove all: dup URL gone everywhere + card closed' ($after2.hits -eq 0 -and $after2.cardGone) ($after2 | ConvertTo-Json -Compress)
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b16-dup: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
