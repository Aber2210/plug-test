# Moox E2E：B18 主页键盘导航（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b18-kbd.ps1 [-Port 9395]
# 流程: 无头 Edge -> 种子 1 清单 3 行 -> j/j/k 焦点移动 -> x 勾选 -> Del 移除 -> ? 速查弹出。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9395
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

$prof = Join-Path $env:TEMP ("moox-b18-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  const A={_id:9700001,title:'KbdList',tabs:[mk('K1','https://k.example/1'),mk('K2','https://k.example/2'),mk('K3','https://k.example/3')],urls:['https://k.example/1','https://k.example/2','https://k.example/3'],tags:[],time:Date.now()-10000,lock:false,star:false};
  await new Promise((res,rej)=>{ const tx=db.transaction('lists','readwrite'); tx.objectStore('lists').put(A); tx.oncomplete=res; });
  db.close(); setTimeout(()=>location.reload(),60); return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed data' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # j/j：焦点移动到第 3 行
  Invoke-CdpEval $Port 'moox' "document.body.focus(); ['j','j'].forEach(k => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 300
  $f1 = Invoke-CdpEval $Port 'moox' "(() => { const f = document.querySelector('.mx-tabrow.kb-focus .mx-tablink'); return f ? f.textContent : 'NONE'; })()"
  Check 'j×2 focuses row 2 (K2)' ("$f1" -eq 'K2') $f1

  # k：回一行
  Invoke-CdpEval $Port 'moox' "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 200
  $f2 = Invoke-CdpEval $Port 'moox' "(() => { const f = document.querySelector('.mx-tabrow.kb-focus .mx-tablink'); return f ? f.textContent : 'NONE'; })()"
  Check 'k moves back to K1' ("$f2" -eq 'K1') $f2

  # x 勾选当前行
  Invoke-CdpEval $Port 'moox' "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 300
  $x = Invoke-CdpEval $Port 'moox' "(() => { const p = document.querySelector('.mx-tabrow.kb-focus .mx-pick'); const bar = document.getElementById('mx-batchbar'); return JSON.stringify({ checked: p ? p.checked : null, barShown: bar && !bar.hidden }); })()" | ConvertFrom-Json
  Check 'x toggles checkbox + batch bar shows' ($x.checked -eq $true -and $x.barShown) ($x | ConvertTo-Json -Compress)

  # Del 移除当前行（K2）
  Invoke-CdpEval $Port 'moox' "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 700
  $del = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const db = await new Promise((res)=>{ const r=indexedDB.open('moox',1); r.onsuccess=()=>res(r.result); });
  const l = await new Promise((res)=>{ const tx=db.transaction('lists','readonly'); const g=tx.objectStore('lists').get(9700001); g.onsuccess=()=>res(g.result); db.close(); });
  return JSON.stringify({ titles: l.tabs.map(t=>t.title) });
})()
"@ | ConvertFrom-Json
  Check 'Del removes focused row (K1 gone)' (($del.titles -join ',') -eq 'K2,K3') ($del.titles -join ',')

  # ? 速查
  Invoke-CdpEval $Port 'moox' "document.body.focus(); document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 400
  $help = Invoke-CdpEval $Port 'moox' "(() => { const d = document.querySelector('.mx-dialog'); return d ? (d.textContent.includes('j / k') || d.textContent.includes('j / k（') ? 'shown' : 'WRONG') : 'NONE'; })()"
  Check '? opens shortcut help dialog' ("$help" -eq 'shown') $help
  Invoke-CdpEval $Port 'moox' "(() => { const ok = document.querySelector('.mx-dialog .kt-btn.primary'); if (ok) ok.click(); return 'ok'; })()" | Out-Null
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b18-kbd: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
