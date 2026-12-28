# Moox E2E A-11：账号页「用量接口挂死 → 局部错误态 → 重试恢复」
# 覆盖：js/account.js inlineRetry（用量明细/套餐看板/会话列表）+ 重试 bust 掉 in-flight 请求
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-slow-api.ps1 [-Port 9371]
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9371
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  $nodeDirs = @(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  foreach ($nd in $nodeDirs) { if (Test-Path -LiteralPath (Join-Path $nd.FullName 'node.exe')) { $env:PATH = $nd.FullName + ';' + $env:PATH; break } }
}
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

. "$PSScriptRoot\_harness.ps1"

$MockPort = $Port + 1
# 只挂第一个 /me/usage 请求：既能看到失败态，又不会占满 Chrome 的 6 个连接
$mock = Start-Process -FilePath 'node' -ArgumentList (Join-Path $PSScriptRoot 'mock-slow-api.mjs'), "$MockPort", '1' -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 1

$ctx = Start-ExtBrowser -ExtensionDir $ExtensionDir -Port $Port
try {
  Check 'extension loaded (SW target)' ($null -ne $ctx.ExtId) $ctx.ExtId
  if (-not $ctx.ExtId) { throw 'extension not loaded' }

  [void](Open-ExtPage -Ctx $ctx -Path 'moox.html')
  Start-Sleep -Seconds 2
  $seed = @"
(async()=>{
  const c=(await chrome.storage.local.get({settings:{}})).settings||{};
  await chrome.storage.local.set({
    settings: Object.assign({},c,{accountServer:'http://127.0.0.1:$MockPort',updatedAt:Date.now()}),
    kt_session: { email:'slow@local', token:'plain-token', loginAt: Date.now(), mode:'remote' }
  });
  location.hash='#/account';
  return 'seeded';
})()
"@
  Check 'seed session + slow server' ((Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js $seed) -eq 'seeded') 'seed'
  Start-Sleep -Milliseconds 400
  [void](Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js "location.reload(); 'reload'")
  # 等页面侧的 10s 超时落地（首个请求一直不返回）：按墙钟轮询至重试按钮出现（至多 30s）
  for ($w = 0; $w -lt 30; $w++) {
    Start-Sleep -Seconds 1
    $wChk = Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js "Array.from(document.querySelectorAll('#main button')).filter(b => (b.textContent || '').includes('重试')).length"
    if ("$wChk" -match '^\d+$' -and [int]$wChk -ge 1) { break }
  }

  $s = Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js "JSON.stringify({ cards:document.querySelectorAll('#main .kt-card').length, retry:Array.from(document.querySelectorAll('#main button')).filter(b=>(b.textContent||'').includes('重试')).length, off:!!document.querySelector('.mx-offline-card'), text:(document.getElementById('main')?.innerText||'') })" | ConvertFrom-Json
  Check 'after timeout: dashboard still renders' ($s.cards -ge 1) ($s | ConvertTo-Json -Compress)
  Check 'after timeout: inline retry button present' ($s.retry -ge 1) ($s | ConvertTo-Json -Compress)
  Check 'after timeout: not a full-page offline card' (-not $s.off) ($s | ConvertTo-Json -Compress)
  # 注：不在此断言「数据未到」——后台可能有自动重试，那属时序观察而非契约

  # 点重试（后续请求 mock 已正常）：一次点击即须恢复，验证 bust 掉 in-flight 的能力
  # 一次点击触发重试恢复（避免同时连点多个卡片重试按钮互相 bust in-flight 请求）
  $clickRetryRes = Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js "(() => { const bs=Array.from(document.querySelectorAll('#main button')).filter(x=>(x.textContent||'').includes('重试')); if (!bs.length) return 'NO_RETRY'; bs[0].click(); return 'clicked'; })()"
  $ok = $false
  $last = ''
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    $last = Invoke-CdpEval -Port $Port -UrlMatch 'moox' -Js "JSON.stringify({ retry:Array.from(document.querySelectorAll('#main button')).filter(b=>(b.textContent||'').includes('重试')).length, text:(document.getElementById('main')?.innerText||'') })"
    $j = $last | ConvertFrom-Json
    if ($j.text -match 'Pro' -and $j.text -match '每日配额') { $ok = $true; break }
  }
  $stats = ''; try { $stats = (Invoke-RestMethod -Uri "http://127.0.0.1:$MockPort/__stats" -TimeoutSec 2 | ConvertTo-Json -Compress) } catch {}
  Check 'after retry click: usage loaded' ($clickRetryRes -eq 'clicked' -and $ok) ("stats=" + $stats + ' ' + $last.Substring(0, [Math]::Min(500, $last.Length)))
} finally {
  Stop-ExtBrowser -Ctx $ctx
  try { Stop-Process -Id $mock.Id -Force -ErrorAction SilentlyContinue } catch { }
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-slow-api: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
