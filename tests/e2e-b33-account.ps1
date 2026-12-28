# Moox E2E：B33 用户侧后台管理全链路（v5 / v2 契约版，波次 V 改造）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b33-account.ps1 [-Port 9533]
# 流程: 隔离 v2 服务端（node dist/index.js）-> 扩载扩展 -> 账号页：
#       注册三段式（sign-up → outbox 取码 → verify 拿 token）-> 登录态五分区仪表盘 ->
#       AI 会话云同步开关 -> 推快照后用量联动 -> 改密（会话轮换）->
#       找回 OTP 两步（旧会话全吊销 + 新密码重登）-> 注销账号（级联 + 登录 401）。
# 安全问题 / 邀请码 / 本机账号域已随 v5 裁决移除，相关断言替换为 v2 等价旅程。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [string]$ServerDir = '',
  [int]$Port = 9533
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

function Read-OutboxOtp([string]$OutboxDir, [string]$Email, [string]$Type) {
  $day = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
  $f = Join-Path $OutboxDir ("{0}.json" -f $day)
  if (-not (Test-Path $f)) { return '' }
  $arr = Get-Content $f -Raw | ConvertFrom-Json
  $hit = $arr | Where-Object { $_.email -eq $Email -and $_.type -eq $Type } | Select-Object -Last 1
  if ($hit) { return $hit.otp } else { return '' }
}

# ---- 隔离服务端实例（v2：node dist/index.js + 临时 SQLite + outbox 落码） ----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-ucp-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null

$prof = Join-Path $env:TEMP ("moox-ucp-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  $extBase = "chrome-extension://$extId"

  # ---- 起隔离服务端（v2：node dist/index.js + 临时 SQLite + outbox 落码）----
  # MOOX_EXTENSION_IDS 必须含扩展 id：插件端浏览器自动携带 chrome-extension:// Origin，
  # 服务端 Origin/Host 白名单（00 安全红线 3）未配置时业务请求一律 403 ORIGIN_FORBIDDEN。
  $env:PORT = "$srvPort"
  $env:NODE_ENV = 'development'
  $env:MOOX_HOST = '127.0.0.1'
  $env:MOOX_DB_PATH = (Join-Path $tmpSrv 'test.db')
  $env:MOOX_OTP_RESEND_COOLDOWN_SECONDS = '0'
  $env:MOOX_EXTENSION_IDS = $extId
  # 权益模型改造 A（CONTRACT §11.2）：/api/v2/sync 对 free（双 false）一律 403 SYNC_NOT_IN_PLAN——
  # 「推快照 → 用量联动」旅程需要 pro 权益：把测试邮箱 bootstrap 为管理员，推快照前自助升 pro
  $env:ADMIN_BOOTSTRAP_EMAIL = 'ucp@test.dev'   # 注意：env 名无 MOOX_ 前缀（server/src/config.ts）
  $srv = Start-Process -FilePath 'node' -ArgumentList (Join-Path $ServerDir 'dist\index.js') -PassThru -WindowStyle Hidden -WorkingDirectory $ServerDir
  $base = "http://127.0.0.1:$srvPort"
  $outboxDir = (Join-Path $tmpSrv 'outbox')  # MOOX_DB_PATH=tmpSrv\test.db → outbox = tmpSrv\outbox
  $up = $false
  for ($i = 0; $i -lt 50; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok' -and $h.version -eq '5.0.0-s2') { $up = $true; break } } catch { Start-Sleep -Milliseconds 400 } }
  Check 'isolated v2 server up (5.0.0-s2)' $up $srvPort

  # ---- 配置服务器地址 + 打开账号页 ----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/account" | Out-Null
  Start-Sleep -Seconds 2
  $setjs = @"
(async () => {
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { accountServer: '$base' });
  await chrome.storage.local.set({ settings: next });
  return 'settings-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $setjs
  Check 'settings: accountServer' ($r -eq 'settings-ok') $r

  # ---- 注册三段式（v2）：sign-up（建号+自动发码）→ outbox 取码 → verify 拿 token ----
  $regjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.signUpEmail({ email: 'ucp@test.dev', password: 'secret123' });
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $regjs
  Check 'sign-up remote account (token null, auto OTP)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'ucp@test.dev' 'email-verification'
  Check 'otp delivered to server outbox' ($otp -match '^\d{6}$') $otp

  $verjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  const r = await m.verifyEmail({ email: 'ucp@test.dev', otp: '$otp' });
  const s = await m.getSession();
  return JSON.stringify({ email: s && s.email, mode: s && s.mode, hasToken: !!(s && s.token) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $verjs) | ConvertFrom-Json
  Check 'verify-email establishes session' ($r.email -eq 'ucp@test.dev' -and $r.mode -eq 'remote' -and $r.hasToken) ($r | ConvertTo-Json -Compress)

  # ---- 登录态仪表盘：五分区卡片齐全（v5 形态） ----
  Invoke-CdpEval $Port 'account' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $cards = Invoke-CdpEval $Port 'account' "(() => {
    const txt = document.getElementById('main').textContent;
    return JSON.stringify({
      usage: txt.includes('云端用量') || txt.toLowerCase().includes('cloud usage'),
      quota: txt.includes('配额') || txt.toLowerCase().includes('quota'),
      planCard: txt.includes('订阅') || txt.toLowerCase().includes('subscription'),
      sessions: txt.includes('设备与会话') || txt.toLowerCase().includes('sessions'),
      aiCloud: !!document.getElementById('acct-aicloud'),
      danger: txt.includes('危险') || txt.toLowerCase().includes('danger'),
      delBtn: !!Array.from(document.querySelectorAll('.kt-btn.danger')).find(b => (b.textContent || '').includes('注销') || (b.textContent || '').toLowerCase().includes('delete')),
      meta: txt.includes('5.0.0-s2')
    });
  })()" | ConvertFrom-Json
  Check 'dashboard cards: usage+quota+plan+sessions+danger' ($cards.usage -and $cards.quota -and $cards.planCard -and $cards.sessions -and $cards.danger) ($cards | ConvertTo-Json -Compress)
  Check 'delete-account button present' ($cards.delBtn) ($cards | ConvertTo-Json -Compress)
  Check 'server version 5.0.0-s2 in account meta' ($cards.meta) ($cards | ConvertTo-Json -Compress)

  # AI 会话云同步开关（账号页）切换生效
  Invoke-CdpEval $Port 'account' "(() => { const c = document.getElementById('acct-aicloud'); c.click(); return 'toggled'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  $chk = Invoke-CdpEval $Port 'account' "((async () => {
    const s = (await chrome.storage.local.get('settings')).settings;
    return JSON.stringify({ aiCloudSync: s.aiCloudSync });
  })())" | ConvertFrom-Json
  Check 'account-page ai cloud toggle persists' ($chk.aiCloudSync -eq 'on') ($chk | ConvertTo-Json -Compress)

  # ---- 权益前置：bootstrap 管理员自助升 pro（§11.2：快照同步是 pro 权益）----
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

  # ---- 推快照 → 用量卡联动（reload 重渲染；v2：/api/v2/sync）----
  $push = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    const sess = await m.getSession();
    const res = await fetch('$base/api/v2/sync?base_version=0', { method: 'POST',
      headers: { Authorization: 'Bearer ' + sess.token, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ format: 'keptab-sync/1', lists: [{ _id: 1, title: '用量测试', tabs: [] }], readlater: [], tombstones: { lists: {}, readlater: {} } }) });
    return JSON.stringify({ st: res.status });
  })())" | ConvertFrom-Json
  Check 'push snapshot via page fetch (v2 sync)' ($push.st -eq 200) ($push | ConvertTo-Json -Compress)
  Invoke-CdpEval $Port 'account' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $usage = Invoke-CdpEval $Port 'account' "(() => {
    const txt = document.getElementById('main').textContent;
    return JSON.stringify({ has: txt.includes('云端用量'), snap1: txt.includes('1 · ') });
  })()" | ConvertFrom-Json
  Check 'usage card shows snapshot count after push' ($usage.has -and $usage.snap1) ($usage | ConvertTo-Json -Compress)

  # ---- 改密：会话轮换（响应新 token 落盘）+ 旧 token 失效 ----
  $cp = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    const oldSess = await m.getSession();
    const oldToken = oldSess.token;
    await m.changePassword({ oldPassword: 'secret123', newPassword: 'fresh456ab' });
    const newSess = await m.getSession();
    const oldProbe = await fetch('$base/api/v2/auth/get-session', { headers: { Authorization: 'Bearer ' + oldToken } });
    const oldBody = await oldProbe.text();
    return JSON.stringify({ rotated: newSess.token !== oldToken, oldDead: oldBody === 'null' });
  })())" | ConvertFrom-Json
  Check 'change-password rotates session token' ($cp.rotated -and $cp.oldDead) ($cp | ConvertTo-Json -Compress)

  # ---- 找回 OTP 两步：发码 → 重置 → 全部会话吊销 → 新密码重登 ----
  $rp = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    await m.requestPasswordReset('ucp@test.dev');
    return 'otp-requested';
  })())"
  Check 'request-password-reset accepted' ($rp -eq 'otp-requested') $rp
  Start-Sleep -Seconds 1
  $otp2 = Read-OutboxOtp $outboxDir 'ucp@test.dev' 'forget-password'
  Check 'reset otp delivered (type=forget-password)' ($otp2 -match '^\d{6}$') $otp2
  $rs = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    await m.resetPassword({ email: 'ucp@test.dev', otp: '$otp2', newPassword: 'reset789cd' });
    const sess = await m.getSession();
    const probe = await fetch('$base/api/v2/me/usage', { headers: { Authorization: 'Bearer ' + sess.token } });
    return JSON.stringify({ usageSt: probe.status });
  })())" | ConvertFrom-Json
  Check 'reset-password revokes all sessions (usage 401)' ($rs.usageSt -eq 401) ($rs | ConvertTo-Json -Compress)
  $li = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    await m.login({ email: 'ucp@test.dev', password: 'reset789cd' });
    const s = await m.getSession();
    return JSON.stringify({ hasToken: !!(s && s.token) });
  })())" | ConvertFrom-Json
  Check 'sign-in with new password after reset' ($li.hasToken) ($li | ConvertTo-Json -Compress)

  # ---- 注销账号（v2 delete-user 密码确认）→ 回登录面板 → 服务端拒绝登录 ----
  $del = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/auth.js');
    await m.deleteAccount({ password: 'reset789cd' });
    const s = await m.getSession();
    return JSON.stringify({ sessionGone: !s });
  })())" | ConvertFrom-Json
  Check 'delete account clears local session' ($del.sessionGone) ($del | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 1
  # 注销后重进账号页（用户视角等价）：本地会话已清 → 应显示 v3 双 tab（验证码登录/账号密码）+ 协议勾选
  Invoke-CdpEval $Port 'account' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $after = Invoke-CdpEval $Port 'account' "(() => {
    const tabs = document.querySelector('.kt-tabs');
    return JSON.stringify({ backToAuth: !!tabs,
      hasOtpTab: !!document.querySelector('[data-tab=otp]'), hasPwdTab: !!document.querySelector('[data-tab=pwd]'),
      hasAgree: !!document.querySelector('.mx-agree input[type=checkbox]') });
  })()" | ConvertFrom-Json
  Check 'back to auth panel after deletion (v3 tabs + agreement)' ($after.backToAuth -and $after.hasOtpTab -and $after.hasPwdTab -and $after.hasAgree) ($after | ConvertTo-Json -Compress)
  $loginSt = 0
  try {
    Invoke-RestMethod -Method Post -Uri "$base/api/v2/auth/sign-in/email" -ContentType 'application/json' -Headers @{ Origin = $base } -Body '{"email":"ucp@test.dev","password":"reset789cd"}' | Out-Null
    $loginSt = 200
  } catch { $loginSt = [int]$_.Exception.Response.StatusCode }
  Check 'server rejects sign-in after account deletion (401)' ($loginSt -eq 401) $loginSt
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { Stop-Process -Id $srv.Id -Force -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Milliseconds 800
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $tmpSrv -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
$results | ForEach-Object { Write-Host ("ENTRY ok={0} :: {1} :: {2}" -f $_.ok, $_.n, $_.d) }
Write-Host ("===== e2e-b33-account: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
