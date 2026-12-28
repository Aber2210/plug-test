# Moox E2E：B19 稍后读导出 Markdown/CSV（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b19-export.ps1 [-Port 9400]
# 流程: 无头 Edge -> 直接 import common.js 断言 MD/CSV 内容生成 -> 工具栏按钮渲染与点击不抛错。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9400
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

$prof = Join-Path $env:TEMP ("moox-b19-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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

  # 内容生成断言（直接调用 common.js 导出函数）
  $gen = Invoke-CdpEval $Port 'readlater' @'
(async () => {
  try {
    const m = await import(chrome.runtime.getURL('js/common.js'));
    const items = [
      { title: 'Doc "quoted"', url: 'https://x.example/1', addedAt: 1700000000000, readAt: 0, tags: ['t1', 't2'], note: 'multi\nline', aiSummary: '' },
      { title: 'Read One', url: 'https://x.example/2', addedAt: 1700000100000, readAt: 1700000200000, tags: [], note: '', aiSummary: 'summary text' }
    ];
    const md = m.exportReadLaterMarkdown(items);
    const csv = m.exportReadLaterCsv(items);
    const csvCell = m.csvCell('a"b');
    return JSON.stringify({
      mdHasTitle: md.includes('# Moox 稍后读'),
      mdHasLink: md.includes('[Doc "quoted"](https://x.example/1)'),
      mdHasUnread: md.includes('https://x.example/1)') && !md.split('\n').find(l => l.includes('x.example/1') && l.includes('✅')),
      mdHasRead: !!md.split('\n').find(l => l.includes('x.example/2') && l.includes('✅')),
      mdHasTags: md.includes('#t1 #t2'),
      mdHasNote: md.includes('备注: multi line'),
      csvHeader: csv.slice(1).split('\n')[0] === '"title","url","addedAt","readAt","tags","note","aiSummary"',
      csvQuoting: csvCell === '"a""b"',
      csvFormula: m.csvCell('=calc!A0') === '"' + String.fromCharCode(39) + '=calc!A0"',
      csvBom: csv.charCodeAt(0) === 0xFEFF,
      csvTagsPipe: csv.includes('"t1|t2"'),
      csvSummary: csv.includes('summary text')
    });
  } catch (e) { return 'ERR: ' + (e && e.message || String(e)); }
})()
'@ | FromJson
  Check 'MD: header/link/read-state/tags/note' ($gen.mdHasTitle -and $gen.mdHasLink -and $gen.mdHasUnread -and $gen.mdHasRead -and $gen.mdHasTags -and $gen.mdHasNote) ($gen | ConvertTo-Json -Compress)
  Check 'CSV: header/quoting/BOM/tags-pipe/summary/formula-guard' ($gen.csvHeader -and $gen.csvQuoting -and $gen.csvBom -and $gen.csvTagsPipe -and $gen.csvSummary -and $gen.csvFormula) ($gen | ConvertTo-Json -Compress)

  # 工具栏按钮渲染 + 点击不抛错
  $menuReady = ''
  for ($i = 0; $i -lt 90; $i++) {
    $menuReady = Invoke-CdpEval $Port 'readlater' "(() => { const items = document.querySelectorAll('#rl-list').length; const b = Array.from(document.querySelectorAll('.kt-toolbar .mx-menubtn > button, .mx-menubtn > button')).find(x => x.textContent.includes('导出') || x.textContent.includes('Export')); return (items && b) ? 'ready' : 'WAIT'; })()"
    if ($menuReady -eq 'ready') { break }
    Start-Sleep -Milliseconds 500
  }
  $menuOpen = Invoke-CdpEval $Port 'readlater' "(() => { try { const menu = Array.from(document.querySelectorAll('.kt-toolbar .mx-menubtn > button, .mx-menubtn > button')).find(x => x.textContent.includes('Export') || x.textContent.includes('导出')); if (!menu) return 'NO_MENU'; menu.click(); return 'opened'; } catch (e) { return 'ERR: ' + e.message; } })()"
  Start-Sleep -Milliseconds 400
  $btn = Invoke-CdpEval $Port 'readlater' "(() => { try { const b = Array.from(document.querySelectorAll('.mx-menubtn-menu.open .kt-btn')).find(x => (x.textContent.includes('⬇ Markdown') || x.textContent.includes('⬇ MD'))); if (!b) return 'NO_BTN'; b.click(); return 'clicked'; } catch (e) { return 'ERR: ' + e.message; } })()"
  Check 'MD export button clickable' ("$menuReady" -eq 'ready' -and "$menuOpen" -eq 'opened' -and "$btn" -eq 'clicked') ("ready=$menuReady open=$menuOpen click=$btn")
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b19-export: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
