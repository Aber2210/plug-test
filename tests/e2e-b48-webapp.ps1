# Moox E2E：B48 Web 工作台（/app）——云快照消费/回写全旅程
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b48-webapp.ps1 [-Port 9530]
# 骨架沿用 b33（隔离 v2 服务端 + 扩展 id Origin 白名单；本套件无 AI 依赖，不起 mock 上游）。
# 流程（全部在浏览器页面上下文走 cookie 会话，与真实 Web 用户一致）：
#   ① 打开 /app（未登录）→ 302 /login?next=/app；
#   ② 页面内注册（sign-up + outbox 取码 + verify-email，同源 fetch 落 cookie）→ 打开 /app；
#   ③ 页面内 POST /api/v2/sync 种子快照（3 清单 + 3 稍后读）→ /app 渲染断言（标题/计数/徽标）；
#   ④ UI 编辑：重命名清单 + 稍后读标已读 + 新增条目 → 防抖推送 → API 侧校验版本与内容；
#   ⑤ 整页 reload → 渲染持久化断言；/account 导航出现「工作台」入口。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [string]$ServerDir = '',
  [int]$Port = 9530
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
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { try { return $raw | ConvertFrom-Json } catch { Write-Host ("RAW-NON-JSON: " + ("$raw")); return $null } } }
function Has-Sub($val, $sub) { if ($null -eq $val) { return $false }; return ("$val").Contains($sub) }

function Read-OutboxOtp([string]$OutboxDir, [string]$Email, [string]$Type) {
  $day = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
  $f = Join-Path $OutboxDir ("{0}.json" -f $day)
  if (-not (Test-Path $f)) { return '' }
  $arr = Get-Content $f -Raw | ConvertFrom-Json
  $hit = $arr | Where-Object { $_.email -eq $Email -and $_.type -eq $Type } | Select-Object -Last 1
  if ($hit) { return $hit.otp } else { return '' }
}

function Invoke-CdpEval([int]$P, [string]$UrlMatch, [string]$Js, [int]$TimeoutSec = 25) {
  # 连接/接收偶发中断（b47 同款）：整体重试一次
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    if ($attempt -gt 0) { Start-Sleep -Milliseconds 900 }
    $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
    $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } | Sort-Object { $_.url.Length } | Select-Object -First 1
    if (-not $t) { if ($attempt -eq 0) { continue }; return 'NO_TARGET' }
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ct = [System.Threading.CancellationToken]::None
    try { $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait() } catch { $ws.Dispose(); if ($attempt -eq 0) { continue }; return 'CONNECT_TIMEOUT' }
    $req = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Js; awaitPromise = $true; returnByValue = $true; userGesture = $true } } | ConvertTo-Json -Depth 6 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
    $buf = New-Object byte[] 8388608
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $out = $null
    $faulted = $false
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
      $ms = New-Object System.IO.MemoryStream; $slice = $false
      do {
        $seg = [ArraySegment[byte]]::new($buf)
        $task = $ws.ReceiveAsync($seg, $ct)
        try { if (-not $task.Wait(3000)) { $slice = $true; break } } catch { $faulted = $true; break }
        if ($task.Result.Count -gt 0) { $ms.Write($buf, 0, $task.Result.Count) }
      } while (-not $task.Result.EndOfMessage)
      if ($faulted) { break }
      if ($slice) { continue }
      $msg = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
      try { $obj = $msg | ConvertFrom-Json } catch { continue }
      if ($obj.id -eq 1) { $out = $obj; break }
    }
    $ws.Dispose()
    if ($faulted) { continue }
    if (-not $out) { if ($attempt -eq 0) { continue }; return 'EVAL_TIMEOUT' }
    if ($out.result.exceptionDetails) { return 'PAGE_ERR: ' + $out.result.exceptionDetails.exception.description }
    return $out.result.result.value
  }
  return 'EVAL_TIMEOUT'
}

# ---- 隔离 v2 服务端（Edge 先启动拿扩展 id 配 Origin 白名单；web cookie 流也走同一白名单）----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-b48-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null
$prof = Join-Path $env:TEMP ("moox-b48-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$ExtensionDir", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1360,860', 'about:blank' -PassThru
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

  $env:PORT = "$srvPort"
  $env:NODE_ENV = 'development'
  $env:MOOX_DB_PATH = (Join-Path $tmpSrv 'test.db')
  $env:MOOX_OTP_RESEND_COOLDOWN_SECONDS = '0'
  $aiPort = 8890 + (Get-Random -Maximum 60)
  $mock = Start-Process -FilePath python -ArgumentList (Join-Path $PSScriptRoot 'mock-ai-upstream.py'), "$aiPort" -PassThru -WindowStyle Hidden
  Start-Sleep -Milliseconds 800
  $env:MOOX_EXTENSION_IDS = $extId
  $env:MOOX_AI_UPSTREAM_BASE = "http://127.0.0.1:$aiPort/v1"
  $env:MOOX_AI_UPSTREAM_KEY = 'test-key'
  $env:MOOX_AI_MODELS = 'mock-model,mock-mini'
  $env:ADMIN_BOOTSTRAP_EMAIL = 'b48-admin@test.dev'
  $env:MOOX_AUTO_APPROVE_SIGNUP = '1'
  $srv = Start-Process -FilePath 'node' -ArgumentList (Join-Path $ServerDir 'dist\index.js') -PassThru -WindowStyle Hidden -WorkingDirectory $ServerDir
  $base = "http://127.0.0.1:$srvPort"
  $outboxDir = (Join-Path $tmpSrv 'outbox')
  $up = $false
  for ($i = 0; $i -lt 50; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok' -and $h.version -eq '5.0.0-s2') { $up = $true; break } } catch { Start-Sleep -Milliseconds 400 } }
  Check 'isolated v2 server up' $up $srvPort

  # ---- ① 未登录打开 /app → 302 /login?next=/app ----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$base/login?next=%2Fapp" | Out-Null
  Start-Sleep -Seconds 3
  $r = Invoke-CdpEval $Port 'login' "(() => JSON.stringify({ url: location.pathname + location.search, loginForm: !!document.querySelector('input[type=email]') }))()" | FromJson
  Check 'logged-out /app redirects to /login?next=/app' ($null -ne $r -and (Has-Sub $r.url '/login') -and (Has-Sub $r.url '/app')) ("$r")

  # ---- ② 页面内注册（同源 fetch 落 cookie）→ 打开 /app ----
  $regjs = @"
(async () => {
  const post = (p2, body) => fetch('$base' + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const su = await post('/api/v2/auth/sign-up/email', { email: 'b48@test.dev', password: 'secret123', name: 'b48' });
  if (su.status !== 200) return 'SIGNUP-' + su.status;
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'login' $regjs
  Check 'in-page sign-up (same-origin cookie flow)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'b48@test.dev' 'email-verification'
  Check 'otp delivered to server outbox' ($otp -match '^\d{6}$') $otp
  $verjs = @"
(async () => {
  const post = (p2, body) => fetch('$base' + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ve = await post('/api/v2/auth/email-otp/verify-email', { email: 'b48@test.dev', otp: '$otp' });
  return 'verify-' + ve.status;
})()
"@
  $r = Invoke-CdpEval $Port 'login' $verjs
  Check 'verify-email establishes cookie session' ($r -eq 'verify-200') $r

  # W3 权益门控：free 无同步权益（403 SYNC_NOT_IN_PLAN）→ 管理员改档 pro（页面内 admin fetch 落 cookie）
  $admjs = @"
(async () => {
  const post = (p2, body) => fetch('$base' + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await post('/api/v2/auth/sign-up/email', { email: 'b48-admin@test.dev', password: 'secret123', name: 'adm' });
  return 'adm-signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'login' $admjs
  Check 'admin sign-up (bootstrap role)' ($r -eq 'adm-signup-ok') $r
  Start-Sleep -Seconds 1
  $admOtp = Read-OutboxOtp $outboxDir 'b48-admin@test.dev' 'email-verification'
  Check 'admin otp delivered' ($admOtp -match '^\d{6}$') $admOtp
  $admVer = @"
(async () => {
  const post = (p2, body) => fetch('$base' + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ve = await post('/api/v2/auth/email-otp/verify-email', { email: 'b48-admin@test.dev', otp: '$admOtp' });
  const j = await ve.json();
  const me = await fetch('$base/api/v2/auth/get-session').then((x) => x.json());
  const li = await post('/api/v2/auth/sign-in/email', { email: 'b48-admin@test.dev', password: 'secret123' });
  const lj = await li.json();
  const users = await fetch('$base/api/v2/admin/users').then((x) => x.json());
  const target = (users.users || []).find((x) => x.email === 'b48@test.dev');
  if (!target) return 'NO_TARGET';
  const up = await fetch('$base/api/v2/admin/users/' + target.id + '/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plan: 'pro' }) });
  return 'replan-' + up.status;
})()
"@
  $r = Invoke-CdpEval $Port 'login' $admVer
  Check 'admin verifies + replans user to pro' ((Has-Sub $r 'replan-200')) $r

  # 管理块把 cookie 换成了 admin 会话：切回 b48 用户（后续 seed/编辑以该身份执行）
  $relog = @"
(async () => {
  const post = (p2, body) => fetch('$base' + p2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const li = await post('/api/v2/auth/sign-in/email', { email: 'b48@test.dev', password: 'secret123' });
  const me = await fetch('$base/api/v2/auth/get-session').then((x) => x.json());
  return JSON.stringify({ st: li.status, email: me && me.user && me.user.email });
})()
"@
  $r = (Invoke-CdpEval $Port 'login' $relog) | FromJson
  Check 're-login as b48 user (cookie back to target user)' ($null -ne $r -and $r.st -eq 200 -and (Has-Sub $r.email 'b48@test.dev')) ("$r")

  # ---- ③ 页面内种子快照（cookie 鉴权 POST /api/v2/sync）→ 打开 /app 渲染 ----
  $seedjs = @"
(async () => {
  const mk = (id, title, n) => ({ _id: id, title: title, tabs: [{ title: 'T1', url: 'https://example.com/' + id + '-a' }, { title: 'T2', url: 'https://example.com/' + id + '-b' }], time: Date.now() - n * 60000, createdAt: Date.now() - n * 60000, star: false, lock: false, archived: false });
  const mkr = (id, title, read) => ({ id: id, url: (id === 'r2' || id === 'r3') ? 'https://example.com/' : 'https://example.com/rl-' + id, title: title, addedAt: Date.now(), updatedAt: Date.now(), readAt: read ? Date.now() : 0, tags: ['web'], note: '', aiSummary: '' });
  const snap = { format: 'keptab-sync/1', exportedAt: Date.now(),
    lists: [mk(1111001, 'B48 清单一', 30), mk(1111002, 'B48 清单二', 20)],
    readlater: [mkr('r1', 'B48 已读条目', true), mkr('r2', 'B48 未读条目', false), mkr('r3', 'B48 未读条目二', false), mkr('r4', 'B48 批量总结目标', false)],
    settings: { mxListTombstones: {}, mxRlTombstones: {} } };
  const r = await fetch('$base/api/v2/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(snap) });
  const j = await r.json().catch(() => ({}));
  return 'seed-' + r.status + ' ' + JSON.stringify(j).slice(0, 140);
})()
"@
  $r = Invoke-CdpEval $Port 'login' $seedjs
  Check 'seed snapshot via cookie-auth sync POST' ((Has-Sub $r 'seed-200')) $r
  Invoke-CdpEval $Port 'login' "(() => { location.href = '$base/app'; return 'nav'; })()" | Out-Null
  Start-Sleep -Seconds 4
  $renderjs = @"
(() => {
  const cards = document.querySelectorAll('#ap-lists .mx-webcard');
  const rlRows = document.querySelectorAll('#ap-rl .kt-item').length;
  const title = document.getElementById('ap-title') ? document.getElementById('ap-title').textContent : '';
  const syncTxt = document.getElementById('ap-sync') ? document.getElementById('ap-sync').textContent : '';
  return JSON.stringify({ title: title, cards: cards.length,
    card1: cards[0] ? (cards[0].querySelector('.card-title') || {}).textContent : '',
    tabs1: cards[0] ? cards[0].querySelectorAll('li').length : 0, rlRows: rlRows, sync: syncTxt });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $renderjs) | FromJson
  Check '/app renders workspace title' ($null -ne $r -and ((Has-Sub $r.title '工作台') -or (Has-Sub $r.title 'Workspace'))) ("$r")
  Check 'lists render: 2 cards, first with 2 tab rows' ($null -ne $r -and $r.cards -eq 2 -and $r.tabs1 -eq 2) ("$r")
  Check 'sync state shows synced (push loop settled)' ($null -ne $r -and ((Has-Sub $r.sync '已同步') -or (Has-Sub $r.sync 'Synced'))) ("$r")

  # ---- ④ UI 编辑：重命名清单 + 稍后读标已读 + 新增条目 → 推送 → API 校验 ----
  # 稍后读 tab 切换（点 UI 按钮而非直接改 DOM 状态）
  Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); return 'tab'; })()" | Out-Null
  Start-Sleep -Milliseconds 600
  $editjs = @"
(async () => {
  const rows = document.querySelectorAll('#ap-rl .kt-item');
  let target = null;
  for (const row of rows) {
    const t = row.querySelector('.title');
    if (t && (t.textContent || '') === 'B48 未读条目二') { target = row; break; }
  }
  if (!target) return 'NO_ROW';
  const mark = target.querySelector('.rl-mark') || Array.from(target.querySelectorAll('.ops button')).find((b) => { const a = b.getAttribute('aria-label') || ''; return a.indexOf('标为已读') >= 0 || a.indexOf('Mark read') >= 0; });
  if (!mark) return 'NO_MARK';
  mark.click();
  await new Promise((r) => setTimeout(r, 1500));   // 防抖 800ms + 推送
  return 'marked';
})()
"@
  $r = Invoke-CdpEval $Port 'app' $editjs
  Check 'UI edit: mark readlater item read via button' ($r -eq 'marked') $r
  $addjs = @"
(async () => {
  document.getElementById('ap-newrl-url').value = 'https://example.com/b48-added';
  document.getElementById('ap-newrl-title').value = 'B48 新增条目';
  document.getElementById('ap-addrl').click();
  await new Promise((r) => setTimeout(r, 1500));
  return 'added';
})()
"@
  $r = Invoke-CdpEval $Port 'app' $addjs
  Check 'UI edit: add readlater item via form' ($r -eq 'added') $r
  # 重命名走 prompt（CDP 注入 window.prompt 应答后点击卡片标题）
  Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-lists').click(); const titles = Array.from(document.querySelectorAll('#ap-lists .card-title')); const t = titles.find((x) => (x.textContent || '') === 'B48 清单一'); if (!t) return 'NO_CARD'; window.prompt = () => 'B48 清单一（已改名）'; t.click(); return 'renamed'; })()" | Out-Null
  Start-Sleep -Seconds 2
  # API 侧校验（页面上下文 cookie GET：版本推进 + 内容持久化）
  $verifyjs = @"
(async () => {
  const r = await fetch('$base/api/v2/sync');
  const snap = await r.json();
  const v = r.headers.get('X-Moox-Version');
  const l1 = (snap.lists || []).find((x) => String(x._id) === '1111001');
  const r3 = (snap.readlater || []).find((x) => x.id === 'r3');
  const added = (snap.readlater || []).find((x) => (x.title || '') === 'B48 新增条目');
  return JSON.stringify({ version: v, renamed: l1 ? l1.title : '', r3Read: !!(r3 && r3.readAt > 0), added: !!added });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $verifyjs) | FromJson
  Check 'pushed to cloud: version advanced + rename persisted' ($null -ne $r -and $r.version -ge 2 -and $r.renamed -eq 'B48 清单一（已改名）') ("$r")
  Check 'pushed to cloud: read-state + new item persisted' ($null -ne $r -and $r.r3Read -and $r.added) ("$r")

  # ---- ③b 深化 1：拖拽（跨清单移动 + 同清单重排）+ 搜索 ----
  # 合成 DragEvent（b8 同款）：源清单首行 → 目标卡片 = 追加到末尾
  $dragjs = @"
(async () => {
  const cards = Array.from(document.querySelectorAll('#ap-lists .mx-webcard'));
  const srcCard = cards.find((c) => { const t = c.querySelector('.card-title'); return t && t.textContent === 'B48 清单一（已改名）'; });
  const dstCard = cards.find((c) => c !== srcCard);
  if (!srcCard || !dstCard) return 'NO_CARDS';
  const srcCount = srcCard.querySelectorAll('li:not(.empty)').length;
  const dstCount = dstCard.querySelectorAll('li:not(.empty)').length;
  const srcLi = srcCard.querySelector('li');
  const dt = new DataTransfer();
  srcLi.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
  dstCard.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, cancelable: true }));
  dstCard.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, cancelable: true }));
  srcLi.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  await new Promise((r) => setTimeout(r, 1500));
  const cards2 = Array.from(document.querySelectorAll('#ap-lists .mx-webcard'));
  const src2 = cards2.find((c) => { const t = c.querySelector('.card-title'); return t && t.textContent === 'B48 清单一（已改名）'; });
  const dst2 = cards2.find((c) => c !== src2);
  return JSON.stringify({ srcCount: srcCount, dstCount: dstCount,
    srcAfter: src2 ? src2.querySelectorAll('li:not(.empty)').length : -1,
    dstAfter: dst2 ? dst2.querySelectorAll('li:not(.empty)').length : -1 });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $dragjs 45) | FromJson
  Check 'drag: tab moved across lists (source -1, target +1)' ($null -ne $r -and $r.srcAfter -eq ($r.srcCount - 1) -and $r.dstAfter -eq ($r.dstCount + 1)) ("$r")

  # API 校验拖拽落库：1111001 剩 1 tab；1111002 有 3 tabs 且含被移入的 URL
  $dragver = @"
(async () => {
  const snap = await fetch('$base/api/v2/sync').then((x) => x.json());
  const l1 = (snap.lists || []).find((x) => String(x._id) === '1111001');
  const l2 = (snap.lists || []).find((x) => String(x._id) === '1111002');
  return JSON.stringify({ l1n: l1 ? l1.tabs.length : -1, l2n: l2 ? l2.tabs.length : -1,
    moved: l2 ? l2.tabs.some((x) => (x.url || '') === 'https://example.com/1111001-a') : false });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $dragver) | FromJson
  Check 'drag persisted: source 1 tab, target 3 tabs with moved URL' ($null -ne $r -and $r.l1n -eq 1 -and $r.l2n -eq 3 -and $r.moved) ("$r")

  # 同清单重排：目标清单第 3 行拖到第 1 行 → 首行 URL 变为被拖行
  $reorderjs = @"
(async () => {
  const cards = Array.from(document.querySelectorAll('#ap-lists .mx-webcard'));
  const card = cards.find((c) => { const t = c.querySelector('.card-title'); return t && t.textContent === 'B48 清单二'; });
  if (!card) return 'NO_CARD';
  const lis = [...card.querySelectorAll('li')].filter((x) => !x.classList.contains('empty'));
  if (lis.length < 3) return 'TOO_FEW';
  const firstUrlBefore = (lis[0].querySelector('a') || {}).getAttribute?.('href') || lis[0].querySelector('a').href;
  const dt = new DataTransfer();
  lis[2].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
  lis[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, cancelable: true }));
  lis[0].dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, cancelable: true }));
  lis[2].dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  await new Promise((r) => setTimeout(r, 1500));
  const card2 = Array.from(document.querySelectorAll('#ap-lists .mx-webcard')).find((c) => { const t = c.querySelector('.card-title'); return t && t.textContent === 'B48 清单二'; });
  const firstUrlAfter = (card2.querySelector('li a') || {}).href || '';
  return JSON.stringify({ before: String(firstUrlBefore), after: String(firstUrlAfter) });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $reorderjs 45) | FromJson
  Check 'drag: same-list reorder moves row to front' ($null -ne $r -and (Has-Sub $r.after '1111001-a') -and -not (Has-Sub $r.before '1111001-a')) ("$r")

  # 搜索：清单标题过滤 + 稍后读过滤 + 清空恢复
  $searchjs = @"
(async () => {
  const inp = document.getElementById('ap-search');
  const setKw = async (v) => { inp.value = v; inp.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 200)); };
  await setKw('清单二');
  const cardsKw = document.querySelectorAll('#ap-lists .mx-webcard').length;
  document.getElementById('ap-tab-rl').click();
  await setKw('B48 已读');
  const rlRows = document.querySelectorAll('#ap-rl .kt-item').length;
  await setKw('');
  const cardsAll = document.querySelectorAll('#ap-lists .mx-webcard').length;
  document.getElementById('ap-tab-lists').click();
  return JSON.stringify({ cardsKw: cardsKw, rlRows: rlRows, cardsAll: cardsAll });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $searchjs 45) | FromJson
  Check 'search: list-title filter narrows cards' ($null -ne $r -and $r.cardsKw -eq 1) ("$r")
  Check 'search: readlater keyword filter narrows rows' ($null -ne $r -and $r.rlRows -eq 1) ("$r")
  Check 'search: cleared restores full lists' ($null -ne $r -and $r.cardsAll -eq 2) ("$r")

  # ---- ⑤ 整页 reload → 渲染持久化 ----
  Invoke-CdpEval $Port 'app' "(() => { location.reload(); return 'r'; })()" | Out-Null
  Start-Sleep -Seconds 4
  $r2 = (Invoke-CdpEval $Port 'app' $renderjs) | FromJson
  # 拖拽后清单二 time 最新排首位（3 tabs）；重命名持久化已由 API 校验覆盖
  Check 'after reload: drag results persist from cloud snapshot' ($null -ne $r2 -and $r2.cards -eq 2 -and ((Has-Sub $r2.card1 '清单二')) -and $r2.tabs1 -eq 3 -and $r2.rlRows -ge 4) ("$r2")

  # ---- ⑤a AI 阅读闭环（深化 2）：阅读视图（/api/v2/ai/extract，SSRF 防护在服务端）+ ✨总结（chat 非流式 → aiSummary 落库推送）----
  # 纪律：页内只做同步点击，等待全走 PS 墙钟（headless 定时器节流下页内 await 轮询不可靠，见 b47 备案）
  $readClick = Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); const rows = document.querySelectorAll('#ap-rl .kt-item'); const row = Array.from(rows).find((x) => { const t = x.querySelector('.title'); return t && t.textContent === 'B48 未读条目'; }); if (!row) return 'NO_ROW'; const read = row.querySelector('a.title'); if (!read) return 'NO_TITLE'; read.click(); return 'read-clicked'; })()" 
  Start-Sleep -Seconds 6
  $r = (Invoke-CdpEval $Port 'app' "(() => { const overlay = document.querySelector('.app-reader'); if (!overlay) return JSON.stringify({ open: false }); const paras = overlay.querySelectorAll('.app-reader-body p').length; const bodyTxt = overlay.querySelector('.app-reader-body').textContent || ''; return JSON.stringify({ open: true, paras: paras, ok: paras > 0 || bodyTxt.length > 20 }); })()") | FromJson
  Check 'reader view: extract paragraphs via server endpoint' ($readClick -eq 'read-clicked' -and $null -ne $r -and $r.open -and $r.ok) ("$r")
  Invoke-CdpEval $Port 'app' "(() => { const c = Array.from(document.querySelectorAll('.app-reader button')).find(b => (b.textContent || '').trim() === '关闭' || (b.textContent || '').trim() === 'Close'); if (c) c.click(); return 'closed'; })()" | Out-Null
  Start-Sleep -Milliseconds 400

  $aiClick = Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); const rows = document.querySelectorAll('#ap-rl .kt-item'); const row = Array.from(rows).find((x) => { const t = x.querySelector('.title'); return t && t.textContent === 'B48 未读条目'; }); if (!row) return 'NO_ROW'; const btn = Array.from(row.querySelectorAll('.ops button.rl-ib')).find(b => { const a = b.getAttribute('aria-label') || ''; return a === '总结' || a === 'Summarize' || a.indexOf('总结') >= 0; }); if (!btn) return 'NO_AI_BTN'; btn.click(); return 'ai-clicked'; })()" 
  Start-Sleep -Seconds 10   # extract + chat（mock 上游）+ 落库推送
  $r = (Invoke-CdpEval $Port 'app' "(() => { const rows = document.querySelectorAll('#ap-rl .kt-item'); const row = Array.from(rows).find((x) => { const t = x.querySelector('.title'); return t && t.textContent === 'B48 未读条目'; }); const sumEl = row ? (row.querySelector('.rl-summary') || (row.nextElementSibling && row.nextElementSibling.classList.contains('rl-summary') ? row.nextElementSibling : null)) : null; const summary = sumEl ? sumEl.textContent : ''; return JSON.stringify({ summary: summary }); })()") | FromJson
  Check 'AI summarize: mock reply lands in aiSummary row display' ($aiClick -eq 'ai-clicked' -and $null -ne $r -and (Has-Sub $r.summary 'MOCK-CHUNK-4 END')) ("$r")

  Start-Sleep -Seconds 2   # 推送落库
  $r = (Invoke-CdpEval $Port 'app' "((async () => { const snap = await fetch('/api/v2/sync').then((x) => x.json()); const it = (snap.readlater || []).find((x) => x.id === 'r2'); return JSON.stringify({ aiSummary: it ? (it.aiSummary || '') : '' }); })())") | FromJson
  Check 'AI summary persisted to cloud snapshot (aiSummary + updatedAt)' ($null -ne $r -and (Has-Sub $r.aiSummary 'MOCK-CHUNK-4 END')) ("$r")

  # ---- ⑤a2 批量操作 + 删除撤销（深化 3；复活语义 = updatedAt 新于墓碑）----
  Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); const picks = Array.from(document.querySelectorAll('#ap-rl .rl-pick')); const on = [picks[0], picks[1]]; for (const c of on) { if (!c.checked) c.click(); } return 'selected'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  $r = (Invoke-CdpEval $Port 'app' "(() => { const bar = document.getElementById('ap-batchbar'); return JSON.stringify({ shown: !bar.classList.contains('hidden'), sel: (bar.querySelector('.app-batchsel') || {}).textContent || '' }); })()") | FromJson
  Check 'batch bar: selection shows count' ($null -ne $r -and $r.shown -and ((Has-Sub $r.sel '已选 2') -or (Has-Sub $r.sel '2 selected'))) ("$r")
  Invoke-CdpEval $Port 'app' "(() => { const ops = document.getElementById('ap-batchbar'); const b = Array.from(ops.querySelectorAll('button')).find((x) => (x.textContent || '').indexOf('批量标已读') >= 0 || (x.textContent || '') === 'Mark read'); if (!b) return 'NO_BTN'; b.click(); return 'clicked'; })()" | Out-Null
  Start-Sleep -Seconds 2
  $r = (Invoke-CdpEval $Port 'app' "((async () => { const snap = await fetch('/api/v2/sync').then((x) => x.json()); const r1 = (snap.readlater || []).find((x) => x.id === 'r1'); const r3 = (snap.readlater || []).find((x) => x.id === 'r3'); return JSON.stringify({ r1read: !!(r1 && r1.readAt > 0), r3read: !!(r3 && r3.readAt > 0) }); })())") | FromJson
  Check 'batch mark-read persisted to cloud (r1+r3)' ($null -ne $r -and $r.r1read -and $r.r3read) ("$r")
  # 批量删除 + 5s 内撤销 → 复活断言（updatedAt 新于墓碑）
  Invoke-CdpEval $Port 'app' "(() => { const picks = Array.from(document.querySelectorAll('#ap-rl .rl-pick')); for (const c of picks) { if (!c.checked) c.click(); } const ops = document.getElementById('ap-batchbar'); const b = Array.from(ops.querySelectorAll('button')).find((x) => (x.textContent || '').indexOf('批量删除') >= 0 || (x.textContent || '') === 'Delete'); b.click(); return 'deleted'; })()" | Out-Null
  Start-Sleep -Milliseconds 600
  $r = (Invoke-CdpEval $Port 'app' "(() => { const bar = document.getElementById('ap-undobar'); return JSON.stringify({ undoShown: !bar.classList.contains('hidden') }); })()") | FromJson
  Check 'undo bar appears within window' ($null -ne $r -and $r.undoShown) ("$r")
  Invoke-CdpEval $Port 'app' "(() => { const u = document.getElementById('ap-undo'); if (u) u.click(); return 'undone'; })()" | Out-Null
  Start-Sleep -Seconds 2
  $r = (Invoke-CdpEval $Port 'app' "((async () => { const snap = await fetch('/api/v2/sync').then((x) => x.json()); const ids = (snap.readlater || []).map((x) => x.id).sort(); return JSON.stringify({ restored: ids.includes('r1') && ids.includes('r2') && ids.includes('r3'), n: (snap.readlater || []).length }); })())") | FromJson
  Check 'undo revives deleted items (restored to cloud snapshot)' ($null -ne $r -and $r.restored -and $r.n -ge 4) ("$r")

  # ---- ⑤a2 AI 批量总结（深化 4）：单按钮 → 逐条 extract→chat→aiSummary（5 条上限）----
  # 前置：r2 已有单条总结（aiSummary 非空被排除），r3 无总结 → 批量按钮仅处理 r3
  $diag = (Invoke-CdpEval $Port 'app' "(() => JSON.stringify({ btn: !!document.getElementById('ap-batchai'), tabRlHidden: document.getElementById('view-rl').classList.contains('hidden'), unread: (() => { const k = Object.keys(localStorage).find((key) => key.startsWith('mxAppState:/x27) && !key.startsWith('mxAppState:orphan:/x27)); const st = k ? JSON.parse(localStorage.getItem(k) || '{}') : {}; return (st.snap && st.snap.readlater) ? st.snap.readlater.filter(x => !(x.readAt > 0) && !(x.aiSummary)).length : -1; })() }))()") | FromJson
  Write-Host ("BATCH-DIAG: " + ($diag | ConvertTo-Json -Compress))
  Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); const b = document.getElementById('ap-batchai'); if (!b) return 'NO_BTN'; b.click(); return 'batch-started'; })()" | Out-Null
  Start-Sleep -Seconds 15   # extract + chat（mock 上游）+ 落库推送
  $r = (Invoke-CdpEval $Port 'app' "((async () => { const snap = await fetch('/api/v2/sync').then((x) => x.json()); const it = (snap.readlater || []).find((x) => x.id === 'r4'); return JSON.stringify({ r4summary: it ? (it.aiSummary || '') : '' }); })())") | FromJson
  Check 'AI batch summarize: dedicated r4 gets summary via batch button' ($null -ne $r -and (Has-Sub $r.r4summary 'MOCK-CHUNK-4 END')) ("$r")

  # ---- ⑤b 离线编辑（PWA 第 1.5 步）：编辑 → 立即 reload 截断防抖推送 → localStorage 还原脏态 → 自动重推 ----
  # 变异与 reload 拆成两个同步 eval（reload 与 awaitPromise 同 eval 会杀上下文 → SOCKET_ERR）
  Invoke-CdpEval $Port 'app' "(() => { document.getElementById('ap-tab-rl').click(); document.getElementById('ap-newrl-url').value = 'https://example.com/b48-offline'; document.getElementById('ap-newrl-title').value = 'B48 离线条目'; document.getElementById('ap-addrl').click(); return 'edited'; })()" | Out-Null
  Invoke-CdpEval $Port 'app' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 4
  $offpoll = @"
(async () => {
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      const snap = await fetch('/api/v2/sync').then((x) => x.json());
      const hit = (snap.readlater || []).find((x) => (x.title || '') === 'B48 离线条目');
      if (hit) return JSON.stringify({ landed: true, url: hit.url });
    } catch { /* 网络抖动重试 */ }
  }
  return JSON.stringify({ landed: false });
})()
"@
  $r = (Invoke-CdpEval $Port 'app' $offpoll 40) | FromJson
  Check 'offline edit: reload-interrupted edit restored from localStorage and auto-pushed' ($null -ne $r -and $r.landed) ("$r")

  $jsLangPush = @'
(async () => {
  try {
    const r0 = await fetch('/api/v2/sync');
    const snap = await r0.json();
    if (!snap || typeof snap !== 'object') return JSON.stringify({ err: 'snap-not-obj', st: r0.status, body: JSON.stringify(snap) });
    snap.settings = Object.assign({}, snap.settings || {}, { mxLang: 'en' });
    const ver = Number(r0.headers.get('X-Moox-Version')) || 0;
    const pr = await fetch('/api/v2/sync?base_version=' + ver, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(snap) });
    const pj = await pr.text();
    const dbg = { getSt: r0.status, ver, postSt: pr.status, body: pj.slice(0, 200), mxLang: snap.settings.mxLang };
    localStorage.setItem('mxB48LangPushDebug', JSON.stringify(dbg));
    return JSON.stringify(dbg);
  } catch (e) {
    const d = 'ERR:' + String((e && e.stack) || e);
    try { localStorage.setItem('mxB48LangPushDebug', d); } catch {}
    return d;
  }
})()
'@
  $rLangPush = Invoke-CdpEval $Port ($base + '/app') $jsLangPush 30
  Write-Host ("B48-LANG-PUSH: " + $rLangPush)
  [void](Invoke-CdpEval $Port ($base + '/app') "localStorage.removeItem('mxWebLang'); location.reload(); 'reloading'")
  Start-Sleep -Seconds 4
  for ($k = 0; $k -lt 25; $k++) {
    $r = (Invoke-CdpEval $Port ($base + '/app') "(() => JSON.stringify({ title: document.getElementById('ap-title') ? document.getElementById('ap-title').textContent : '', href: location.href }))()") | FromJson
    if ($null -ne $r -and (Has-Sub $r.title 'Workspace')) { break }
    Start-Sleep -Milliseconds 500
  }
  $dbgLang = Invoke-CdpEval $Port $base "localStorage.getItem('mxB48LangPushDebug') || 'none'"
  Check 'settings mxLang sync: web title switches to en' ($null -ne $r -and (Has-Sub $r.title 'Workspace')) ("$r dbg=$dbgLang push=$rLangPush")

  # ---- ⑦ PWA：manifest / SW / 页面内注册 ----
  $mf = Invoke-RestMethod -Uri "$base/manifest.webmanifest" -TimeoutSec 5
  Check 'PWA manifest served (start_url=/app, standalone)' ($mf.start_url -eq '/app' -and $mf.display -eq 'standalone' -and $mf.icons.Count -ge 2) ($mf | ConvertTo-Json -Compress)
  $swjs = Invoke-WebRequest -Uri "$base/sw.js" -TimeoutSec 5 -UseBasicParsing
  Check 'sw.js served no-cache JS' ($swjs.StatusCode -eq 200 -and $swjs.Headers['Cache-Control'] -like '*no-cache*' -and (Has-Sub $swjs.Content 'cache-first')) ("ct=" + $swjs.Headers['Content-Type'])
  $swreg = Invoke-CdpEval $Port 'app' @'
(async () => {
  if (!('serviceWorker' in navigator)) return 'NO_SW_API';
  for (let i = 0; i < 12; i++) {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg && (reg.active || reg.installing || reg.waiting)) return JSON.stringify({ ok: true, scope: reg.scope, state: (reg.active || reg.installing || reg.waiting).state });
    await new Promise((r) => setTimeout(r, 500));
  }
  return JSON.stringify({ ok: false });
})()
'@ 30 | FromJson
  Check 'page registers service worker (secure-context 127.0.0.1)' ($null -ne $swreg -and $swreg.ok) ("$swreg")

  # ---- ⑥ /account 导航出现工作台入口 ----
  Invoke-CdpEval $Port 'app' "(() => { location.href = '$base/account'; return 'nav'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $navr = Invoke-CdpEval $Port 'account' "(() => { const a = Array.from(document.querySelectorAll('.acct-links a')).find((x) => (x.getAttribute('href') || '') === '/app'); return JSON.stringify({ there: !!a }); })()" | FromJson
  Check '/account nav links to /app workspace' ($null -ne $navr -and $navr.there) ("$navr")

} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { Stop-Process -Id $srv.Id -Force -ErrorAction SilentlyContinue } catch {}
  try { Stop-Process -Id $mock.Id -Force -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Milliseconds 800
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $tmpSrv -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
$results | ForEach-Object { Write-Host ("ENTRY ok={0} :: {1} :: {2}" -f $_.ok, $_.n, $_.d) }
Write-Host ("===== e2e-b48-webapp: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
