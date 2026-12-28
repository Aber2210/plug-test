# Moox E2E 总入口：顺序跑全部扩展套件 + 汇总（P-114 真实计数 / 完整日志落盘 / not_run 拦截 / 严格 KNOWN-LIMITED）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-all.ps1 [-ExtensionDir <repo-root>] [-BasePort 9411] [-LogDir <dir>] [-Shell pwsh|powershell]
param(
  [string]$ExtensionDir = '',
  [int]$BasePort = 9411,
  [string]$LogDir = '',
  [string]$Shell = ''
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  $nodeDirs = @(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  foreach ($nd in $nodeDirs) { if (Test-Path -LiteralPath (Join-Path $nd.FullName 'node.exe')) { $env:PATH = $nd.FullName + ';' + $env:PATH; break } }
}
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
if (-not $LogDir) { $LogDir = Join-Path $env:TEMP ('moox-e2e-logs\' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-p' + $PID) }
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
. (Join-Path $PSScriptRoot 'e2e-verdict.ps1')

# 选择子进程 PowerShell：显式 -Shell > 本机可用 pwsh > Windows PowerShell 5.1（所有 .ps1 已统一 UTF-8 BOM）
$childShell = $Shell
if (-not $childShell) {
  $pwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
  $childShell = if ($pwshCmd) { $pwshCmd.Source } else { 'powershell' }
}
Write-Host ("e2e-all: ExtensionDir={0}" -f $ExtensionDir)
Write-Host ("e2e-all: childShell={0} logDir={1}" -f $childShell, $LogDir)

$suites = @(
  @{ Name = 'i18n mirror';            Script = 'check-i18n-mirror.ps1';     MinExecuted = 20; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'repo hygiene';           Script = 'check-repo-hygiene.ps1';    MinExecuted = 1;  PassMarker = 'PASS repo hygiene: 无保留名/垃圾文件'; KnownLimit = $null },
  @{ Name = 'smoke';                  Script = 'e2e-smoke.ps1';             MinExecuted = 10;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'p0 dbmerge';             Script = 'e2e-p0-dbmerge.ps1';         MinExecuted = 8;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b35 fixes';              Script = 'e2e-b35-fixes.ps1';          MinExecuted = 12;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b36 reader';             Script = 'e2e-b36-reader.ps1';         MinExecuted = 6;  PassMarker = ''; KnownLimit = @{ MinExecuted = 6; MaxFailures = 3; AllowedNames = @('reader overlay opens with extracted article', 'reader marks item read automatically', 'reader has open-original action'); DetailPattern = '^(NO_TARGET|EVAL_TIMEOUT)' } },
  @{ Name = 'sse-follow';             Script = 'e2e-sse-follow.ps1';         MinExecuted = 18;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b6 batch';               Script = 'e2e-b6-batch.ps1';           MinExecuted = 22;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b7 rl-batch';            Script = 'e2e-b7-rlbatch.ps1';         MinExecuted = 9;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b8 dragdrop';            Script = 'e2e-b8-dragdrop.ps1';        MinExecuted = 5;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b29 assistant';          Script = 'e2e-b29-assistant.ps1';      MinExecuted = 16; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b30 markdown';           Script = 'e2e-b30-markdown.ps1';       MinExecuted = 15; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b31 aicloud';            Script = 'e2e-b31-aicloud.ps1';        MinExecuted = 21; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b33 usercp';             Script = 'e2e-b33-account.ps1';        MinExecuted = 20;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b47 rl-ai';              Script = 'e2e-b47-rl-assistant.ps1';   MinExecuted = 19; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b48 web-app';            Script = 'e2e-b48-webapp.ps1';         MinExecuted = 39; PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b49 optgroups';          Script = 'e2e-b49-optgroups.ps1';      MinExecuted = 15;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b39 uc-dash';            Script = 'e2e-b39-uc-dashboard.ps1';   MinExecuted = 53;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b15 purge';              Script = 'e2e-b15-purge.ps1';          MinExecuted = 7;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b16 dup';                Script = 'e2e-b16-dup.ps1';            MinExecuted = 7;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b17 tags';               Script = 'e2e-b17-tags.ps1';           MinExecuted = 5;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b18 kbd-home';           Script = 'e2e-b18-kbd.ps1';            MinExecuted = 7;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b19 export';             Script = 'e2e-b19-export.ps1';         MinExecuted = 4;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b22 kbd-rl';             Script = 'e2e-b22-rlkbd.ps1';          MinExecuted = 6;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'b38 sync-harden';        Script = 'e2e-b38-synharden.ps1';      MinExecuted = 16;  PassMarker = ''; KnownLimit = $null },
  @{ Name = 'slow-api';               Script = 'e2e-slow-api.ps1';           MinExecuted = 6;  PassMarker = ''; KnownLimit = $null }
)

function Invoke-Suite([string]$ScriptPath, [int]$P, [string]$LogFile, [string]$LoadDir = $ExtensionDir) {
  $out = & $childShell -NoProfile -ExecutionPolicy Bypass -File $ScriptPath -ExtensionDir $LoadDir -Port $P 2>&1
  $code = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
  $lines = @($out | ForEach-Object { if ($null -eq $_) { '' } else { $_.ToString() } })
  $text = ($lines -join "`n") + "`n"
  [System.IO.File]::WriteAllText($LogFile, $text, (New-Object System.Text.UTF8Encoding($true)))
  return @{ Code = $code; Text = $text; LogPath = $LogFile }
}

function Show-FailureDetail([hashtable]$Run, [string]$Label) {
  Write-Host ("  --- failure detail for {0}: log={1} ---" -f $Label, $Run.LogPath)
  $lines = $Run.Text -split "`r?`n"
  $failLines = @($lines | Where-Object { $_ -match '^FAIL ' })
  if ($failLines.Count -gt 0) { $failLines | Select-Object -First 20 | ForEach-Object { Write-Host ("    " + $_) } }
  $tail = @($lines | Where-Object { $_.Length -gt 0 } | Select-Object -Last 25)
  Write-Host "  --- tail of log ---"
  $tail | ForEach-Object { Write-Host ("  | " + $_) }
}

$failed = New-Object System.Collections.ArrayList
$limited = New-Object System.Collections.ArrayList
$flaky = New-Object System.Collections.ArrayList
$passedList = New-Object System.Collections.ArrayList
$notRunTotal = 0

# 浏览器套件统一加载干净扩展载荷暂存目录（避免 Chrome 目录监听主仓根下大量 artifacts/ 副本而卡死）；
# 非浏览器的 check-*.ps1 仓库检查仍传真实 $ExtensionDir。脚本路径与查找仍用原 $ExtensionDir。
$repoRootDir = $ExtensionDir
$browserExtDir = Join-Path $env:TEMP ('moox-e2e-clean-ext-' + $PID + '-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
New-Item -ItemType Directory -Force -Path $browserExtDir | Out-Null
foreach ($item in Get-ChildItem -LiteralPath $repoRootDir -Force) {
  if ($item.PSIsContainer -and @('js', 'css', 'images', '_locales', 'client-core', 'shared') -contains $item.Name) {
    Copy-Item -LiteralPath $item.FullName -Destination $browserExtDir -Recurse -Force
  } elseif (-not $item.PSIsContainer -and ($item.Name -eq 'manifest.json' -or $item.Name -eq 'service_worker.js' -or $item.Name -eq 'config.json' -or $item.Name.EndsWith('.html'))) {
    Copy-Item -LiteralPath $item.FullName -Destination $browserExtDir -Force
  }
}
if (-not $env:MOOX_EDGE) {
  foreach ($cand in @((Join-Path $repoRootDir '.chromium-e2e\.cfte2e\chrome-win64\chrome.exe'), (Join-Path $repoRootDir '.chromium-e2e\chrome-win\chrome.exe'))) {
    if (Test-Path -LiteralPath $cand) { $env:MOOX_EDGE = (Resolve-Path -LiteralPath $cand).Path; break }
  }
}
Write-Host ("e2e-all: staged clean browser ExtensionDir={0}" -f $browserExtDir)

try {
$i = 0
foreach ($s in $suites) {
  $port = $BasePort + ($i - 1) * 10
  # 若首选端口已有残留监听，向后顺延到空闲端口（避免连到陈旧浏览器 CDP）
  for ($pf = 0; $pf -lt 20; $pf++) {
    $busy = $false
    try { $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Parse('127.0.0.1'), $port); $l.Start(); $l.Stop() } catch { $busy = $true }
    if (-not $busy) { break }
    $port++
  }
  $i++
  $safeName = ($s.Script -replace '\.ps1$', '')
  $log1 = Join-Path $LogDir ("{0:D2}-{1}-run1.log" -f $i, $safeName)
  $log2 = Join-Path $LogDir ("{0:D2}-{1}-run2.log" -f $i, $safeName)
  Write-Host ""
  Write-Host ("===== [{0}/{1}] {2} (port {3}) =====" -f $i, $suites.Count, $s.Name, $port)
  $scriptPath = Join-Path $repoRootDir ('tests\' + $s.Script)
  if (-not (Test-Path -LiteralPath $scriptPath)) {
    [void]$failed.Add(("{0} (script missing)" -f $s.Name))
    $notRunTotal++
    continue
  }
  $loadDir = if ($s.Script -like 'e2e-*.ps1') { $browserExtDir } else { $repoRootDir }
  $r1 = Invoke-Suite $scriptPath $port $log1 $loadDir
  $v = Get-E2ESuiteVerdict -Run1 $r1 -PassMarker $s.PassMarker -KnownLimit $s.KnownLimit -MinExecuted $s.MinExecuted
  # 仅非早停的首跑失败给一次重跑以区分 FLAKY；早停（not_run）直接判 FAIL 不重跑洗白
  if ($v.Status -eq 'FAILED' -and -not $v.NotRun) {
    Write-Host ("  -> failed ({0} asserts); retry once on fresh port {2} to separate flake from regression (log: {1})" -f $v.FailedCount, $log1, ($port + 1))
    Start-Sleep -Seconds 2
    $r2 = Invoke-Suite $scriptPath ($port + 1) $log2 $loadDir
    $v = Get-E2ESuiteVerdict -Run1 $r1 -Run2 $r2 -PassMarker $s.PassMarker -KnownLimit $s.KnownLimit -MinExecuted $s.MinExecuted
    if ($v.Status -ne 'PASSED') { Show-FailureDetail $r2 $s.Name }
  } elseif ($v.Status -eq 'FAILED') {
    Show-FailureDetail $r1 $s.Name
  }

  if ($v.Status -eq 'PASSED') {
    [void]$passedList.Add($s.Name)
  } elseif ($v.Status -eq 'FLAKY') {
    [void]$flaky.Add(("{0} (passed on retry)" -f $s.Name))
    Write-Host ("  -> FLAKY: {0}" -f $v.Reason)
  } elseif ($v.Status -eq 'KNOWN-LIMITED') {
    [void]$limited.Add(("{0} ({1} asserts, known env limit)" -f $s.Name, $v.FailedCount))
    Write-Host ("  -> KNOWN-LIMITED: {0}" -f $v.Reason)
  } else {
    if ($v.NotRun) { $notRunTotal++ }
    [void]$failed.Add(("{0} ({1}, executed={2})" -f $s.Name, $v.Reason, $v.Executed))
  }
}

Write-Host ""
Write-Host ("===== e2e-all SUMMARY suites={0} passed={1} flaky={2} known_limited={3} failed={4} not_run={5}" -f $suites.Count, $passedList.Count, $flaky.Count, $limited.Count, $failed.Count, $notRunTotal)
Write-Host ("e2e-all logs: {0}" -f $LogDir)
if ($flaky.Count) { Write-Host ("===== e2e-all: FLAKY (passed on retry): " + ($flaky -join ', ')) }
if ($limited.Count) { Write-Host ("===== e2e-all: KNOWN-LIMITED (non-blocking): " + ($limited -join ', ')) }
if ($failed.Count -gt 0 -or $notRunTotal -gt 0) {
  Write-Host ("===== e2e-all: FAILED suites ({0}): {1}" -f $failed.Count, ($failed -join ', '))
  exit 1
}
Write-Host "===== e2e-all: ALL SUITES PASSED (or non-blocking)"
exit 0
} finally {
  if ($browserExtDir -and (Test-Path -LiteralPath $browserExtDir)) {
    Remove-Item -LiteralPath $browserExtDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
