# Moox E2E：B22 稍后读键盘导航 + 今日统计（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b22-rlkbd.ps1 [-Port 9408]
# 流程: 无头 Edge -> 种子 4 条（2 条今日）-> 计数徽章含今日 -> j/j 焦点 -> x 勾选 -> Del 删除。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9408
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

$prof = Join-Path $env:TEMP ("moox-b22-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html%23/readlater" | Out-Null
  Start-Sleep -Seconds 2

  $seed = @'
(async () => {
  const now = Date.now();
  const today0 = new Date(); today0.setHours(0,0,0,0);
  const items = [
    { id: 'c1', url: 'https://c.example/1', title: 'C-One', addedAt: today0.getTime() + 1000, readAt: 0, tags: [], note: '', aiSummary: '' },
    { id: 'c2', url: 'https://c.example/2', title: 'C-Two', addedAt: today0.getTime() + 2000, readAt: 0, tags: [], note: '', aiSummary: '' },
    { id: 'c3', url: 'https://c.example/3', title: 'C-Three', addedAt: now - 2*86400000, readAt: 0, tags: [], note: '', aiSummary: '' },
    { id: 'c4', url: 'https://c.example/4', title: 'C-Four', addedAt: now - 3*86400000, readAt: 0, tags: [], note: '', aiSummary: '' }
  ];
  await chrome.storage.local.set({ readlater: items });
  setTimeout(() => location.reload(), 60);
  return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'readlater' $seed
  Check 'seed 4 items (2 today)' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  $badge = Invoke-CdpEval $Port 'readlater' "document.getElementById('rl-count').textContent"
  Check 'badge shows today +2' ("$badge" -like '*今日 +2*' -or "$badge" -like '*+2 today*') $badge

  # j/j → 焦点第 3 行（C-Three）
  Invoke-CdpEval $Port 'readlater' "document.body.focus(); ['j','j'].forEach(k => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 300
  $f1 = Invoke-CdpEval $Port 'readlater' "(() => { const f = document.querySelector('#rl-list .kt-item.kb-focus'); return f ? f.dataset.id : 'NONE'; })()"
  Check 'j×2 focuses second item (c2)' ("$f1" -eq 'c2') $f1

  # x 勾选
  Invoke-CdpEval $Port 'readlater' "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 300
  $x = Invoke-CdpEval $Port 'readlater' "JSON.stringify({ checked: document.querySelector('#rl-list .kt-item.kb-focus .rl-pick').checked, barShown: !document.getElementById('rl-batchbar').hidden })" | ConvertFrom-Json
  Check 'x toggles checkbox + batch bar' ($x.checked -eq $true -and $x.barShown) ($x | ConvertTo-Json -Compress)

  # Del 删除当前行
  Invoke-CdpEval $Port 'readlater' "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })); 'ok'" | Out-Null
  Start-Sleep -Milliseconds 700
  $del = Invoke-CdpEval $Port 'readlater' @"
(async () => {
  const it = (await chrome.storage.local.get('readlater')).readlater || [];
  return JSON.stringify({ ids: it.map(x => x.id) });
})()
"@ | ConvertFrom-Json
  Check 'Del removes c2' (($del.ids -join ',') -eq 'c1,c3,c4') ($del.ids -join ',')
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b22-rlkbd: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
