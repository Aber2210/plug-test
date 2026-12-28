# Moox E2E：B7 稍后读多选批量（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b7-rlbatch.ps1 [-Port 9367]
# 流程: 无头 Edge -> 种子 4 条稍后读 -> 勾选 2 条批量标为已读 -> 批量加标签（对话框）->
#       批量删除（确认）-> 校验存储与渲染。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9367
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET)') { Write-Host ("RAW-BAD-JSON: " + $s); return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { Write-Host ("RAW-NON-JSON: " + $s + " ERR=" + $_.Exception.Message); return [pscustomobject]@{ __err = $s } } } }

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

$prof = Join-Path $env:TEMP ("moox-b7-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html%23/readlater" | Out-Null
  Start-Sleep -Seconds 2

  $seed = @'
(async () => {
  const items = [
    { id: 'b7a', url: 'https://b7.example/a', title: 'Item A', addedAt: 1700000100001, readAt: 0, tags: [], note: '', aiSummary: '' },
    { id: 'b7b', url: 'https://b7.example/b', title: 'Item B', addedAt: 1700000100002, readAt: 0, tags: [], note: '', aiSummary: '' },
    { id: 'b7c', url: 'https://b7.example/c', title: 'Item C', addedAt: 1700000100003, readAt: 0, tags: ['keep'], note: '', aiSummary: '' },
    { id: 'b7d', url: 'https://b7.example/d', title: 'Item D', addedAt: 1700000100004, readAt: 0, tags: [], note: '', aiSummary: '' }
  ];
  await chrome.storage.local.set({ readlater: items });
  setTimeout(() => location.reload(), 60);
  return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'readlater' $seed
  Check 'seed 4 items' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # 勾选 A、B（第 1、2 个勾选框）
  $pick = Invoke-CdpEval $Port 'readlater' "(() => { const ps = Array.from(document.querySelectorAll('.rl-pick')); ps[0].click(); ps[1].click(); return 'picked:' + ps.length; })()"
  Check 'checkboxes present + 2 picked' ($pick -eq 'picked:4') $pick
  Start-Sleep -Milliseconds 300
  $bar = Invoke-CdpEval $Port 'readlater' "JSON.stringify({ hidden: document.getElementById('rl-batchbar').hidden, label: document.getElementById('rl-selcount').textContent })" | FromJson
  Check 'batch bar shows 2 selected' (-not $bar.hidden -and $bar.label -like '*2*') ($bar | ConvertTo-Json -Compress)

  # 批量标为已读
  $actRead = Invoke-CdpEval $Port 'readlater' "(() => { const bs = Array.from(document.querySelectorAll('#rl-batchbar button')); const b = bs.find(x => { const a = (x.getAttribute('aria-label') || x.getAttribute('data-tip') || ''); return a.includes('标为已读') || a.toLowerCase().includes('mark read'); }); if (!b) return 'NO_BTN'; b.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 800
  $st1 = Invoke-CdpEval $Port 'readlater' @"
(async () => {
  const it = (await chrome.storage.local.get('readlater')).readlater || [];
  return JSON.stringify({ read: it.filter(x => x.readAt > 0).map(x => x.id), unread: it.filter(x => !(x.readAt > 0)).map(x => x.id) });
})()
"@ | FromJson
  Check 'batch mark-read hits A,B only' ($actRead -eq 'ok' -and $st1.read -contains 'b7a' -and $st1.read -contains 'b7b' -and $st1.unread -contains 'b7c' -and $st1.unread -contains 'b7d') ("act=" + $actRead + ' ' + ($st1 | ConvertTo-Json -Compress))

  # 批量加标签到 B7C（勾选第 3 个）
  Invoke-CdpEval $Port 'readlater' "(() => { const ps = Array.from(document.querySelectorAll('.rl-pick')); ps[2].click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 300
  $actTag = Invoke-CdpEval $Port 'readlater' "(() => { const bs = Array.from(document.querySelectorAll('#rl-batchbar button')); const b = bs.find(x => { const a = (x.getAttribute('aria-label') || x.getAttribute('data-tip') || ''); return a.includes('批量加标签') || a.toLowerCase().includes('batch tag'); }); if (!b) return 'NO_BTN'; b.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 500
  $actTagDlg = Invoke-CdpEval $Port 'readlater' "(() => { const inp = document.querySelector('.mx-dialog input'); const ok = document.querySelector('.mx-dialog .kt-btn.primary'); if (!inp || !ok) return 'NO_DIALOG'; inp.value = 'batch, 测试'; inp.dispatchEvent(new Event('input', {bubbles:true})); ok.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 800
  $st2 = Invoke-CdpEval $Port 'readlater' @"
(async () => {
  const it = (await chrome.storage.local.get('readlater')).readlater || [];
  const c = it.find(x => x.id === 'b7c');
  return JSON.stringify({ tags: c.tags });
})()
"@ | FromJson
  Check 'batch tags merged into C' ($actTag -eq 'ok' -and $actTagDlg -eq 'ok' -and $st2.tags -contains 'keep' -and $st2.tags -contains 'batch' -and $st2.tags -contains '测试') ("acts=" + $actTag + '/' + $actTagDlg + ' ' + ($st2 | ConvertTo-Json -Compress))

  # 批量删除 A、B（先清选择，重新勾选 1、2）
  $actClear = Invoke-CdpEval $Port 'readlater' "(() => { const b = Array.from(document.querySelectorAll('#rl-batchbar button')).find(x => { const a = (x.getAttribute('aria-label') || x.getAttribute('data-tip') || ''); return a.includes('取消选择') || a.toLowerCase().includes('clear'); }); if (!b) return 'NO_BTN'; b.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 300
  Invoke-CdpEval $Port 'readlater' "(() => { const ps = Array.from(document.querySelectorAll('.rl-pick')); ps[0].click(); ps[1].click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 300
  $actDel = Invoke-CdpEval $Port 'readlater' "(() => { const bs = Array.from(document.querySelectorAll('#rl-batchbar button')); const b = bs.find(x => { const a = (x.getAttribute('aria-label') || x.getAttribute('data-tip') || ''); return a.includes('删除所选') || a.toLowerCase().includes('delete'); }); if (!b) return 'NO_BTN'; b.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 500
  $actDelDlg = Invoke-CdpEval $Port 'readlater' "(() => { const ok = document.querySelector('.mx-dialog .kt-btn.danger'); if (!ok) return 'NO_DIALOG'; ok.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 800
  $st3 = Invoke-CdpEval $Port 'readlater' @"
(async () => {
  const it = (await chrome.storage.local.get('readlater')).readlater || [];
  return JSON.stringify({ ids: it.map(x => x.id), rendered: document.querySelectorAll('#rl-list .kt-item').length });
})()
"@ | FromJson
  Check 'batch remove deletes A,B' ($actClear -eq 'ok' -and $actDel -eq 'ok' -and $actDelDlg -eq 'ok' -and $st3.ids.Count -eq 2 -and $st3.ids -contains 'b7c' -and $st3.ids -contains 'b7d') ("acts=" + $actClear + '/' + $actDel + '/' + $actDelDlg + ' ' + ($st3 | ConvertTo-Json -Compress))
  Check 'render shows 2 rows after removal' ($st3.rendered -eq 2) $st3.rendered

  # 标签 chips 联动：批量标签后应出现 #batch / #测试 / #keep
  $chips = Invoke-CdpEval $Port 'readlater' "Array.from(document.querySelectorAll('#rl-tags button')).map(b => b.textContent).join('|')"
  Check 'tag chips include batch-added tags' ($chips -like '*batch*' -and $chips -like '*keep*') $chips
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b7-rlbatch: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
