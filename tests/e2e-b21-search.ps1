# Moox E2E：B21 主页搜索 tag:/site: 前缀（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b21-search.ps1 [-Port 9405]
# 流程: 无头 Edge -> 种子 3 清单（不同 tags/域名）-> 分别断言 tag:/site:/组合/纯文本过滤。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9405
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

$prof = Join-Path $env:TEMP ("moox-b21-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  const A={_id:9800001,title:'WorkList',tabs:[mk('Jira','https://jira.corp.example/1'),mk('Confluence','https://wiki.corp.example/2')],urls:['https://jira.corp.example/1','https://wiki.corp.example/2'],tags:['work'],time:Date.now()-30000,lock:false,star:false};
  const B={_id:9800002,title:'NewsList',tabs:[mk('HN','https://news.ycombinator.com/x')],urls:['https://news.ycombinator.com/x'],tags:['fun'],time:Date.now()-20000,lock:false,star:false};
  const C={_id:9800003,title:'Mixed',tabs:[mk('Corp news','https://news.corp.example/3')],urls:['https://news.corp.example/3'],tags:['work','fun'],time:Date.now()-10000,lock:false,star:false};
  for (const l of [A,B,C]) await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed data' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  $searchAndRead = {
    param($q)
    Invoke-CdpEval $Port 'moox' "(() => { const s = document.getElementById('mx-search'); s.value = '$q'; s.dispatchEvent(new Event('input', {bubbles:true})); return 'ok'; })()" | Out-Null
    Start-Sleep -Milliseconds 400
    Invoke-CdpEval $Port 'moox' "JSON.stringify(Array.from(document.querySelectorAll('.mx-content .mx-card')).map(c => ({ id: c.dataset.id, rows: c.querySelectorAll('.mx-tabrow').length })))" | ConvertFrom-Json
  }

  # tag:work → WorkList(2行) + Mixed(2行)
  $r1 = & $searchAndRead 'tag:work'
  Check 'tag:work matches 2 lists full rows' ($r1.Count -eq 2 -and ($r1 | Where-Object { $_.id -eq '9800001' }).rows -eq 2 -and ($r1 | Where-Object { $_.id -eq '9800003' }).rows -eq 1) ($r1 | ConvertTo-Json -Compress)

  # site:news → 只有含 news 域名的行：NewsList(HN 1行) + Mixed(Corp news 1行)
  $r2 = & $searchAndRead 'site:news'
  Check 'site:news matches rows only' ($r2.Count -eq 2 -and ($r2 | Where-Object { $_.id -eq '9800002' }).rows -eq 1 -and ($r2 | Where-Object { $_.id -eq '9800003' }).rows -eq 1) ($r2 | ConvertTo-Json -Compress)

  # 组合：tag:fun site:ycombinator → 只有 NewsList 的 HN 行
  $r3 = & $searchAndRead 'tag:fun site:ycombinator'
  Check 'tag+site combo narrows to NewsList HN row' ($r3.Count -eq 1 -and $r3[0].id -eq '9800002' -and $r3[0].rows -eq 1) ($r3 | ConvertTo-Json -Compress)

  # 纯文本仍工作：jira → WorkList 1 行
  $r4 = & $searchAndRead 'jira'
  Check 'plain text still filters rows' ($r4.Count -eq 1 -and $r4[0].id -eq '9800001' -and $r4[0].rows -eq 1) ($r4 | ConvertTo-Json -Compress)

  # 清空恢复
  $r5 = & $searchAndRead ''
  Check 'clear restores all' ($r5.Count -eq 3) ($r5 | ConvertTo-Json -Compress)
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $prof -and $_.CommandLine -like ("*" + $prof + "*") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
  # Edge 子进程退出有延迟，profile 里的 SQLite 可能仍被占用：带重试删除
  for ($i = 0; $i -lt 5; $i++) {
    try { Remove-Item -Recurse -Force $prof -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }
  }
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b21-search: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
