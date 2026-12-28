# Moox E2E：SSE 实时同步跟随 + 稍后读标签筛选（B5 专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-sse-follow.ps1 [-Port 9353]
# 流程: 隔离服务端实例 -> 无头 Edge 注册远程账号并开启自动同步 -> 打开主页（SSE 在线）->
#       服务端外部推入新清单 -> 断言主页数秒内自动跟随 -> 断言版本链收敛（回推且不虚增）->
#       稍后读标签 chips 筛选断言。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [string]$ServerDir = '',
  [int]$Port = 9353
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  $nodeDirs = @(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  foreach ($nd in $nodeDirs) { if (Test-Path -LiteralPath (Join-Path $nd.FullName 'node.exe')) { $env:PATH = $nd.FullName + ';' + $env:PATH; break } }
}
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
if (-not $ServerDir) { $ServerDir = (Resolve-Path (Join-Path $PSScriptRoot '..\server')).Path }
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

function Post-Json([string]$Url, [object]$Body, [string]$Token) {
  $json = $Body | ConvertTo-Json -Depth 10 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $headers = @{ 'Content-Type' = 'application/json; charset=utf-8' }
  if ($Token) { $headers['Authorization'] = 'Bearer ' + $Token }
  Invoke-RestMethod -Method Post -Uri $Url -Body $bytes -Headers $headers
}

function Read-OutboxOtp([string]$OutboxDir, [string]$Email, [string]$Type) {
  $day = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
  $f = Join-Path $OutboxDir ("{0}.json" -f $day)
  if (-not (Test-Path $f)) { return '' }
  $arr = Get-Content $f -Raw | ConvertFrom-Json
  $hit = $arr | Where-Object { $_.email -eq $Email -and $_.type -eq $Type } | Select-Object -Last 1
  if ($hit) { return $hit.otp } else { return '' }
}

# ---- 隔离 v2 服务端（先 Edge 拿扩展 id 配 Origin 白名单）----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-sse-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null

# ---- 无头 Edge + 扩展 ----
$prof = Join-Path $env:TEMP ("moox-sse-prof-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  $extBase = "chrome-extension://$extId"

  # v2 服务端（Origin 白名单 + outbox 落码）
  $env:PORT = "$srvPort"
  $env:NODE_ENV = 'development'
  $env:MOOX_HOST = '127.0.0.1'
  $env:MOOX_DB_PATH = (Join-Path $tmpSrv 'test.db')
  $env:MOOX_OTP_RESEND_COOLDOWN_SECONDS = '0'
  $env:MOOX_EXTENSION_IDS = $extId
  # 权益模型改造 A 后 /api/v2/sync 为 pro 权益（free 一律 403 SYNC_NOT_IN_PLAN）——
  # 沿用 e2e-b33 的升档机制：把测试邮箱 bootstrap 为管理员，注册后自助升 pro
  $env:ADMIN_BOOTSTRAP_EMAIL = 'sse-live@test.dev'   # 注意：env 名无 MOOX_ 前缀（server/src/config.ts）
  $srv = Start-Process -FilePath 'node' -ArgumentList (Join-Path $ServerDir 'dist\index.js') -PassThru -WindowStyle Hidden -WorkingDirectory $ServerDir
  $base = "http://127.0.0.1:$srvPort"
  $outboxDir = (Join-Path $tmpSrv 'outbox')
  $up = $false
  for ($i = 0; $i -lt 50; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok' -and $h.version -eq '5.0.0-s2') { $up = $true; break } } catch { Start-Sleep -Milliseconds 400 } }
  Check 'isolated v2 server up (5.0.0-s2)' $up $srvPort

  # 打开账号页：配置服务器 + 自动同步，动态 import auth 模块注册（走真实 setSession 加密链路）
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/account" | Out-Null
  Start-Sleep -Seconds 2
  $setjs = @"
(async () => {
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { accountServer: '$base', accountAutoSync: 'on' });
  await chrome.storage.local.set({ settings: next });
  return 'settings-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $setjs
  Check 'settings: accountServer + autoSync on' ($r -eq 'settings-ok') $r

  $regjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.signUpEmail({ email: 'sse-live@test.dev', password: 'secret123' });
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $regjs
  Check 'sign-up remote account (v2)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'sse-live@test.dev' 'email-verification'
  Check 'otp delivered to outbox' ($otp -match '^\d{6}$') $otp
  $verjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.verifyEmail({ email: 'sse-live@test.dev', otp: '$otp' });
  const s = await m.getSession();
  return JSON.stringify({ mode: s && s.mode, hasToken: !!(s && s.token) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $verjs) | ConvertFrom-Json
  Check 'verify-email establishes session' ($r.mode -eq 'remote' -and $r.hasToken) ($r | ConvertTo-Json -Compress)

  # ---- 权益前置：bootstrap 管理员自助升 pro（§11.2：同步是 pro 权益，free 推快照 403）----
  $promo = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    const sess = await m.getSession();
    const u = await (await fetch('$base/api/v2/me/usage', { headers: { Authorization: 'Bearer ' + sess.token } })).json();
    const r = await fetch('$base/api/v2/admin/users/' + u.user.id + '/plan', { method: 'POST',
      headers: { Authorization: 'Bearer ' + sess.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }) });
    return JSON.stringify({ st: r.status, plan: u.plan });
  })())" | ConvertFrom-Json
  if ($promo.st -ne 200) { Write-Host ("WARN pro upgrade failed: " + ($promo | ConvertTo-Json -Compress)) }

  # 打开主页：watchRemoteSync 条件满足，SSE 上线
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html" | Out-Null
  Start-Sleep -Seconds 3
  $probe = 'SSE-远端清单'
  $before = Invoke-CdpEval $Port 'moox' "document.body.innerText.includes('$probe')"
  Check 'home before push: remote list absent' ($before -eq $false) $before

  # 第二个会话令牌（模拟另一台设备）从外部推入新清单
  $loginR = Invoke-RestMethod -Method Post -Uri "$base/api/v2/auth/sign-in/email" -ContentType 'application/json; charset=utf-8' -Headers @{ Origin = $base } -Body '{"email":"sse-live@test.dev","password":"secret123"}'
  $t2 = $loginR.token
  Check 'second session token (v2 sign-in)' ($t2 -and $t2.Length -ge 20) $t2
  $nowMs = [int64]((Get-Date).ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds
  $snap = @{
    format = 'keptab-sync/1'
    exportedAt = $nowMs
    lists = @(@{ _id = 556001; title = $probe; tabs = @(@{ url = 'https://example.com/sse-live'; title = 'SSE live card'; favIconUrl = ''; pinned = $false; muted = $false }); urls = @('https://example.com/sse-live'); tags = @(); time = $nowMs; lock = $false; star = $false })
    readlater = @()
    settings = @{}
  }
  $pushR = Invoke-RestMethod -Method Post -Uri "$base/api/v2/sync?base_version=0" -ContentType 'application/json; charset=utf-8' -Headers @{ Authorization = 'Bearer ' + $t2; Origin = $base } -Body ([System.Text.Encoding]::UTF8.GetBytes(($snap | ConvertTo-Json -Depth 10 -Compress)))
  Check 'external push accepted (v2 sync)' ($pushR.version -ge 1) ($pushR | ConvertTo-Json -Compress)

  # 轮询主页：SSE change -> SW 拉取合并 -> 广播 -> 卡片出现
  $followed = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 1
    $hit = Invoke-CdpEval $Port 'moox' "document.body.innerText.includes('$probe')"
    if ($hit -eq $true) { $followed = $true; break }
  }
  Check 'home follows remote push within seconds (SSE)' $followed "polls=$($i + 1)"

  # 版本收敛（v2 语义：云端只存最新版）：客户端 SSE 拉取合并后回推一次，之后稳定不再虚增
  # （-UseBasicParsing：PS5.1 的 Invoke-WebRequest 默认 IE 解析路径在本环境抛 NullReferenceException，
  #   显式绕过——2026-11-02 收尾波次实测修复）
  Start-Sleep -Seconds 4
  $v1 = Invoke-WebRequest -UseBasicParsing -Uri "$base/api/v2/sync" -Headers @{ Authorization = 'Bearer ' + $t2 }
  $cloudV1 = [int]([string]($v1.Headers['X-Moox-Version']) | Select-Object -First 1)
  Start-Sleep -Seconds 3
  $v2r = Invoke-WebRequest -UseBasicParsing -Uri "$base/api/v2/sync" -Headers @{ Authorization = 'Bearer ' + $t2 }
  $cloudV2 = [int]([string]($v2r.Headers['X-Moox-Version']) | Select-Object -First 1)
  Check 'version converged, no ping-pong inflation' ($cloudV1 -eq $cloudV2 -and $cloudV1 -ge 1) "cloud=$cloudV1 then $cloudV2 (v2 stores latest only; v1 versions-history endpoint retired)" 

  # ---- 稍后读标签筛选 chips ----
  $seedjs = @"
(async () => {
  const items = [
    { id: 'rl1', url: 'https://a.example/1', title: 'Frontend One', addedAt: 1700000001000, readAt: 0, tags: ['frontend', 'R6'], note: '', aiSummary: '' },
    { id: 'rl2', url: 'https://a.example/2', title: 'Frontend Two', addedAt: 1700000002000, readAt: 0, tags: ['frontend'], note: '', aiSummary: '' },
    { id: 'rl3', url: 'https://a.example/3', title: 'Design Idea', addedAt: 1700000003000, readAt: 0, tags: ['design'], note: '', aiSummary: '' }
  ];
  await chrome.storage.local.set({ readlater: items });
  return 'seeded';
})()
"@
  $r = Invoke-CdpEval $Port 'moox' $seedjs
  Check 'readlater seeded' ($r -eq 'seeded') $r
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/readlater" | Out-Null
  Start-Sleep -Seconds 2
  $chips = Invoke-CdpEval $Port 'readlater' "Array.from(document.querySelectorAll('#rl-tags button')).map(b => b.textContent).join('|')"
  Check 'tag chips render (all + 3 tags)' ($chips -like '*frontend*' -and $chips -like '*design*' -and $chips -like '*R6*' -and $chips -like '*全部*') $chips
  $chipClick1 = Invoke-CdpEval $Port 'readlater' "(() => { const b = Array.from(document.querySelectorAll('#rl-tags button')).find(x => x.textContent.includes('design')); if (!b) return 'NO_CHIP'; b.click(); return 'clicked'; })()"
  Start-Sleep -Milliseconds 600
  $filtered = Invoke-CdpEval $Port 'readlater' "JSON.stringify({ n: document.querySelectorAll('#rl-list .kt-item').length, hasDesign: document.body.innerText.includes('Design Idea'), hasFrontend: document.body.innerText.includes('Frontend One') })" | ConvertFrom-Json
  Check 'chip filter shows only tagged item' ($chipClick1 -eq 'clicked' -and $filtered.n -eq 1 -and $filtered.hasDesign -and -not $filtered.hasFrontend) ($filtered | ConvertTo-Json -Compress)
  Invoke-CdpEval $Port 'readlater' "Array.from(document.querySelectorAll('#rl-tags button')).find(b => b.textContent.trim() === '全部').click(); 'clicked'"
  Start-Sleep -Milliseconds 600
  $allN = Invoke-CdpEval $Port 'readlater' "document.querySelectorAll('#rl-list .kt-item').length"
  Check 'all chip restores 3 items' ($allN -eq 3) $allN

  # 版本号
  # B10：连接状态上报 + 状态行
  $sseState = Invoke-CdpEval $Port 'moox' "((async () => JSON.stringify((await chrome.storage.local.get('mxSseState')).mxSseState || {}))())" | ConvertFrom-Json
  Check 'sse state reported connected' ($sseState.state -eq 'connected') ($sseState | ConvertTo-Json -Compress)
  # 直接 import 注册不会重渲染仪表盘：先重载 account.html 让 renderDashboard 画状态行
  Invoke-CdpEval $Port 'account' "location.reload(); 'reloading'" | Out-Null
  Start-Sleep -Seconds 3
  $acctTxt = Invoke-CdpEval $Port 'account' "(() => { const elx = document.getElementById('acct-sse-state'); return elx ? elx.textContent : 'NO_SPAN'; })()"
  Check 'account page shows live status' ($acctTxt -like '*已连接*' -or $acctTxt -like '*connected*') $acctTxt

  $mv = Invoke-CdpEval $Port 'account' "chrome.runtime.getManifest().version"
  $mvExpected = (Get-Content (Join-Path $ExtensionDir 'manifest.json') -Raw | ConvertFrom-Json).version
  Check "manifest = $mvExpected" ($mv -eq $mvExpected) $mv
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { $srv.Kill() } catch {}
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof, $tmpSrv -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-sse-follow: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
