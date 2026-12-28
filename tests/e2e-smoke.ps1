# Moox 扩展 E2E 冒烟测试（每轮迭代必跑）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-smoke.ps1 [-Port 9350]
# 流程: 无头 Edge 加载扩展 -> 灌种子数据 -> 五页渲染断言 -> 搜索态删行回归(P0-1) ->
#       稍后读经消息总线加条目 -> 设置/账号/AI 页冒烟。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9350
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

$prof = Join-Path $env:TEMP ("moox-smoke-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  Check 'extension loaded (SW target)' ($null -ne $extId) $extId
  if (-not $extId) { throw 'no extension' }

  $base = "chrome-extension://$extId"
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$base/moox.html" | Out-Null
  Start-Sleep -Seconds 3

  # --- seed: 2 lists (A: Alpha/Beta/Gamma, B: Delta) ---
  $seed = @'
(async () => {
  const db = await new Promise((res,rej)=>{ const r=indexedDB.open('moox',1);
    r.onupgradeneeded=()=>{ const d=r.result; if(!d.objectStoreNames.contains('lists')){ const s=d.createObjectStore('lists',{keyPath:'_id'}); s.createIndex('urls','urls',{multiEntry:true}); s.createIndex('tags','tags',{multiEntry:true}); } };
    r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
  const mk=(t,u)=>({url:u,title:t,favIconUrl:'',pinned:false,muted:false});
  const l1={_id:9000001,title:'List A',tabs:[mk('Alpha Doc','https://alpha.example/d'),mk('Beta Doc','https://beta.example/d'),mk('Gamma Doc','https://gamma.example/d')],urls:['https://alpha.example/d','https://beta.example/d','https://gamma.example/d'],tags:[],time:Date.now()-100000,lock:false,star:false};
  const l2={_id:9000002,title:'List B',tabs:[mk('Delta Doc','https://delta.example/d')],urls:['https://delta.example/d'],tags:[],time:Date.now()-90000,lock:false,star:true};
  for (const l of [l1,l2]) await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed data' ($r -eq 'seeded'), $r
  Start-Sleep -Seconds 2

  # --- home render + search-delete regression (P0-1) ---
  $homejs = @'
(async () => {
  const out = {};
  out.header = document.querySelectorAll('.mx-header').length;
  out.cards = Array.from(document.querySelectorAll('.mx-content .mx-card')).map(c=>c.dataset.id);
  const search = document.querySelector('#mx-search');
  search.value = 'gamma';
  search.dispatchEvent(new Event('input',{bubbles:true}));
  await new Promise(r=>setTimeout(r,350));
  out.filtered = Array.from(document.querySelectorAll('.mx-card[data-id="9000001"] .mx-tabrow .mx-tablink')).map(a=>a.textContent);
  const del = document.querySelector('.mx-card[data-id="9000001"] .mx-rops button.del');
  del.click();
  await new Promise(r=>setTimeout(r,500));
  const rec = await new Promise((res)=>{ const r2=indexedDB.open('moox',1); r2.onsuccess=()=>{ const db=r2.result; const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').get(9000001); g.onsuccess=()=>{res(g.result); db.close();}; }; });
  out.afterDelete = rec.tabs.map(t=>t.title);
  search.value=''; search.dispatchEvent(new Event('input',{bubbles:true}));
  await new Promise(r=>setTimeout(r,300));
  return JSON.stringify(out);
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $homejs | ConvertFrom-Json
  Check 'home: single header' ($r.header -eq 1), $r.header
  Check 'home: 2 cards render' ($r.cards.Count -eq 2 -and $r.cards -contains '9000001' -and $r.cards -contains '9000002'), ($r.cards -join ',')
  Check 'home: search filters to Gamma' ($r.filtered.Count -eq 1 -and $r.filtered[0] -eq 'Gamma Doc'), ($r.filtered -join ',')
  Check 'home: P0-1 delete hits Gamma not Alpha' ($r.afterDelete.Count -eq 2 -and $r.afterDelete -notcontains 'Gamma Doc' -and $r.afterDelete -contains 'Alpha Doc'), ($r.afterDelete -join ',')

  # --- readlater via message bus ---
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$base/moox.html%23/readlater" | Out-Null
  Start-Sleep -Seconds 3
  $rljs = @'
(async () => {
  const m = await import(chrome.runtime.getURL('js/common.js'));
  const u = await import(chrome.runtime.getURL('js/ui.js'));
  u.unwrap(await m.sendMsg('readlater.add', { url: 'https://rl.example/x', title: 'RL Item' }));
  const items = u.unwrap(await m.sendMsg('readlater.list'));
  await new Promise(r=>setTimeout(r,300));
  return JSON.stringify({ count: items.length, rendered: document.body.textContent.includes('RL Item') });
})()
'@
  $r = Invoke-CdpEval $Port 'readlater' $rljs | ConvertFrom-Json
  Check 'readlater: add via bus + render' ($r.count -ge 1 -and $r.rendered), ($r | ConvertTo-Json -Compress)

  # --- options / account / ai smoke ---
  foreach ($pg in @('options', 'account', 'ai')) {
    Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$base/moox.html%23/$pg" | Out-Null
    $js = '(() => JSON.stringify({h: document.querySelectorAll(".mx-header").length, ready: !!document.querySelector(".kt-main, .mx-home")}))()'
    $r = $null
    for ($k = 0; $k -lt 20; $k++) {
      Start-Sleep -Milliseconds 600
      $r = Invoke-CdpEval $Port $pg $js | ConvertFrom-Json
      if ($null -ne $r -and $r.h -eq 1 -and $r.ready) { break }
    }
    Check ("smoke " + $pg) ($r.h -eq 1 -and $r.ready) ($r | ConvertTo-Json -Compress)
  }
}
finally {
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}
$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-smoke: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
exit $(if ($failed.Count) { 1 } else { 0 })
