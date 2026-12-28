# Moox E2E 共享启动器（PS + CDP）
# 背景：各套件各自重复实现「起 Edge / 等 SW / 开扩展页 / CDP eval / 清理」，且部分还在整仓复制
# （node_modules 6.4GB）或用 tabs.create 开页（headless 下不稳）。本文件统一为一份。
# 用法：在套件里 dot-source 后调用
#   $ctx = Start-ExtBrowser -ExtensionDir $ExtensionDir -Port $Port
#   Open-ExtPage -Ctx $ctx -Path 'moox.html' -Hash '#/home'
#   $v = Invoke-CdpEval -Port $ctx.Port -UrlMatch 'moox' -Js 'document.title'
#   Stop-ExtBrowser -Ctx $ctx
# 约定：不复制仓库（直接 --load-extension 源目录）；需要注入调试钩子时用 -CopyTo。

$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Start-ExtBrowser {
  param(
    [Parameter(Mandatory = $true)][string]$ExtensionDir,
    [Parameter(Mandatory = $true)][int]$Port,
    [string]$ProfilePrefix = 'moox-e2e',
    [string]$CopyTo = '',
    [string[]]$ExtraArgs = @()
  )
  $loadDir = $ExtensionDir
  if ($CopyTo) {
    # 只复制产品文件（照 b36 的做法：/XD 排除 node_modules/artifacts/.chromium-e2e 等）
    robocopy $ExtensionDir $CopyTo /E /XD ".git" "artifacts" ".chromium-e2e" "node_modules" "server" "docs" "tests" "_scratch" "gui-test-screenshots" "images-scratch" /XF "*.zip" "*.log" "package.json" "package-lock.json" /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy failed: $LASTEXITCODE" }
    $loadDir = $CopyTo
  }
  $prof = Join-Path $env:TEMP ("$ProfilePrefix-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $prof | Out-Null
  $edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $ExtensionDir '.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $ExtensionDir '.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $ExtensionDir '.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $ExtensionDir '.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
  $argList = @('--headless=new', "--user-data-dir=$prof", "--load-extension=$loadDir",
    '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860') + $ExtraArgs
  $proc = Start-Process -FilePath $edge -ArgumentList $argList -PassThru

  $extId = $null
  for ($i = 0; $i -lt 90 -and -not $extId; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      $sw = $list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' } | Select-Object -First 1
      if ($sw) { $extId = ($sw.url -split '/')[2] }
    } catch { }
  }
  return @{ Proc = $proc; Profile = $prof; ExtId = $extId; Port = $Port; LoadDir = $loadDir }
}

function Open-ExtPage {
  param(
    [Parameter(Mandatory = $true)][hashtable]$Ctx,
    [string]$Path = 'moox.html',
    [string]$Hash = '',
    [int]$TimeoutSec = 20
  )
  if (-not $Ctx.ExtId) { throw 'extension not loaded (no ExtId)' }
  $url = "chrome-extension://$($Ctx.ExtId)/$Path$Hash"
  # 新 Chrome 只认 PUT；失败时回退 GET（旧版）
  try { Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$($Ctx.Port)/json/new?$url" | Out-Null }
  catch { try { Invoke-RestMethod -Uri "http://127.0.0.1:$($Ctx.Port)/json/new?$url" | Out-Null } catch { } }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$($Ctx.Port)/json/list"
      if ($list | Where-Object { $_.type -eq 'page' -and $_.url -like "*$Path*" }) { return $url }
    } catch { }
  }
  throw "page target not found: $url"
}

function Invoke-CdpEval {
  param(
    [Parameter(Mandatory = $true)][int]$Port,
    [string]$UrlMatch = 'moox',
    [Parameter(Mandatory = $true)][string]$Js,
    [int]$TimeoutSec = 30
  )
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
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
      while (-not $task.Wait(3000)) { if ($sw.Elapsed.TotalSeconds -gt $TimeoutSec) { $slice = $true; break } }
      if ($slice) { break }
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

function Stop-ExtBrowser {
  param([hashtable]$Ctx)
  if (-not $Ctx) { return }
  # 只终止本上下文自己启动的 PID 树及携带本 profile 参数的子进程，并等待退出，避免跨套件残留浏览器干扰
  try { if ($Ctx.Proc -and -not $Ctx.Proc.HasExited) { & taskkill.exe /PID $Ctx.Proc.Id /T /F 2>$null | Out-Null } } catch { }
  try {
    Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Ctx.Profile) } |
      ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
  } catch {}
  for ($w = 0; $w -lt 20; $w++) {
    Start-Sleep -Milliseconds 300
    $left = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Ctx.Profile) })
    if ($left.Count -eq 0) { break }
  }
  try { Remove-Item -LiteralPath $Ctx.Profile -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

function Read-OutboxOtp {
  param([string]$OutboxDir, [string]$Email, [string]$Type = 'sign-in')
  $day = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
  $f = Join-Path $OutboxDir ("{0}.json" -f $day)
  if (-not (Test-Path $f)) { return '' }
  $arr = Get-Content $f -Raw | ConvertFrom-Json
  $hit = $arr | Where-Object { $_.email -eq $Email -and $_.type -eq $Type } | Select-Object -Last 1
  if ($hit) { return $hit.otp } else { return '' }
}

function Wait-ExtSwTarget {
  param([int]$Port, [int]$TimeoutSec = 10)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      if ($list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' }) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 250
  }
  return $false
}

# MV3 的 SW 空闲即被回收：直接 eval 会 NO_TARGET。先由页面发消息唤醒，再等 target。
function Wake-ExtSw {
  param([hashtable]$Ctx, [int]$TimeoutSec = 10)
  [void](Invoke-CdpEval -Port $Ctx.Port -UrlMatch 'moox' -Js "new Promise((res)=>{const t=setTimeout(()=>res('TIMEOUT'),3000);chrome.runtime.sendMessage({type:'alive'},()=>{clearTimeout(t);res('ok')})})")
  return (Wait-ExtSwTarget -Port $Ctx.Port -TimeoutSec $TimeoutSec)
}

function Invoke-SwEval {
  param(
    [Parameter(Mandatory = $true)][hashtable]$Ctx,
    [Parameter(Mandatory = $true)][string]$Js,
    [int]$TimeoutSec = 30,
    [int]$Retries = 3
  )
  for ($i = 0; $i -lt $Retries; $i++) {
    if (-not (Wait-ExtSwTarget -Port $Ctx.Port -TimeoutSec 6)) { [void](Wake-ExtSw -Ctx $Ctx) }
    $r = Invoke-CdpEval -Port $Ctx.Port -UrlMatch 'service_worker.js' -Js $Js -TimeoutSec $TimeoutSec
    if ($r -ne 'NO_TARGET') { return $r }
    Start-Sleep -Milliseconds 400
  }
  return 'NO_TARGET'
}

# 兼容旧套件：等待出现任意 containing 'moox' 的页面 target
function Wait-PageTarget {
  param([int]$P, [int]$Sec = 15)
  $deadline = (Get-Date).AddSeconds($Sec)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
      if ($list | Where-Object { $_.type -eq 'page' -and $_.url -like '*moox*' }) { return $true }
    } catch { }
  }
  return $false
}
