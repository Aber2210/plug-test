# Moox E2E：B17 清单标签管理器（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b17-tags.ps1 [-Port 9392]
# 流程: 无头 Edge -> 种子 3 清单带标签 -> 打开管理器 -> 断言聚合计数 -> 重命名全局生效 ->
#       删除全局生效。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9392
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

$prof = Join-Path $env:TEMP ("moox-b17-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  const A={_id:9600001,title:'T-A',tabs:[],urls:[],tags:['work','前端'],time:Date.now()-30000,lock:false,star:false};
  const B={_id:9600002,title:'T-B',tabs:[],urls:[],tags:['work'],time:Date.now()-20000,lock:false,star:false};
  const C={_id:9600003,title:'T-C',tabs:[],urls:[],tags:['前端','misc'],time:Date.now()-10000,lock:false,star:false};
  for (const l of [A,B,C]) await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(l); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed 3 lists with tags' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # 打开管理器
  Invoke-CdpEval $Port 'moox' "(() => { const b = Array.from(document.querySelectorAll('.mx-toolbar button')).find(x => x.textContent.includes('🏷')); b.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 600
  $st = Invoke-CdpEval $Port 'moox' "(() => { const c = document.getElementById('mx-tagcard'); if (!c) return 'NO_CARD'; const rows = Array.from(c.querySelectorAll('span')).map(x => x.textContent); return JSON.stringify({ hasWork: c.textContent.includes('#work'), hasQd: c.textContent.includes('#前端'), hasMisc: c.textContent.includes('#misc') }); })()" | ConvertFrom-Json
  Check 'tag stats aggregated' ($st.hasWork -and $st.hasQd -and $st.hasMisc) ($st | ConvertTo-Json -Compress)

  # 重命名 work -> job（第一行的 重命名 按钮）
  Invoke-CdpEval $Port 'moox' "(() => { const c = document.getElementById('mx-tagcard'); const row = Array.from(c.children).find(x => x.textContent && x.textContent.includes('#work')); const b = Array.from(row.querySelectorAll('.kt-btn')).find(x => !x.classList.contains('danger')); b.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  Invoke-CdpEval $Port 'moox' "(() => { const inp = document.querySelector('.mx-dialog input'); inp.value = 'job'; inp.dispatchEvent(new Event('input', {bubbles:true})); document.querySelector('.mx-dialog .kt-btn.primary').click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 800
  $ren = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  const tagsOf = (id) => rows.find(x => x._id === id).tags;
  return JSON.stringify({ a: tagsOf(9600001), b: tagsOf(9600002), c: tagsOf(9600003) });
})()
"@ | ConvertFrom-Json
  Check 'rename applied globally (work -> job)' ($ren.a -contains 'job' -and $ren.b -contains 'job' -and -not ($ren.a -contains 'work')) ($ren | ConvertTo-Json -Compress)

  # 删除 前端
  Invoke-CdpEval $Port 'moox' "(() => { const c = document.getElementById('mx-tagcard'); const row = Array.from(c.children).find(x => x.textContent && x.textContent.includes('#前端')); const b = Array.from(row.querySelectorAll('.kt-btn')).find(x => x.classList.contains('danger')); b.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  Invoke-CdpEval $Port 'moox' "(() => { const ok = document.querySelector('.mx-dialog .kt-btn.danger'); ok.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 800
  $del = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const rows = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').getAll(); g.onsuccess=()=>res(g.result); db.close(); });
  return JSON.stringify({ anyQd: rows.some(x => (x.tags||[]).includes('前端')), a: rows.find(x=>x._id===9600001).tags });
})()
"@ | ConvertFrom-Json
  Check 'delete applied globally' (-not $del.anyQd -and $del.a -contains 'job') ($del | ConvertTo-Json -Compress)
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b17-tags: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
