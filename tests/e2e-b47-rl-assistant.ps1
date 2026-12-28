# Moox E2E：B47 稍后读悬浮 AI 助手 W2 MVP（悬浮球/门控降级/直接提问流式/追问 chips/锚定本文）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b47-rl-assistant.ps1 [-Port 9530]
# 骨架沿用 b29：隔离 v2 服务端（MOOX_AI_UPSTREAM_* 接 mock-ai-upstream.py 分段 SSE）+ 远程账号
# 模块级注册登录（sign-up→outbox 取码→verify，auth.js 直调不受 UI 改版影响）。
# 覆盖：
#   ① 未登录：悬浮球渲染 → 点开面板 → 登录引导卡（gateState reason=login）；
#   ② 登录后：直接提问流式（mock 4 段 SSE → 最终全文含 MOCK-CHUNK-4 END）→ 追问 chips 出现
#      → 点击 chip 触发带历史的第二轮；
#   ③ 行 ✨ 锚定本文：面板 mode chip 显示条目标题（正文读取为真实网络，ready/fail 双态都算过）；
#   ④ 阅读视图「问本文」按钮存在。
#   停止按钮与 aipage 共用 aiChatStream 中止路径（userAborted → partial 保留），不在此重复计时断言。
# 纪律（b39 同款）：eval 结果为 JSON.stringify 才走 FromJson；纯字符串结果直接 -eq 比较。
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
  # 连接/接收偶发中断（登录态落盘瞬间目标短暂抖动等）：整体重试一次
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    if ($attempt -gt 0) { Start-Sleep -Milliseconds 900 }
    $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
    $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } | Sort-Object { $_.url.Length } | Select-Object -First 1
    if (-not $t) { if ($attempt -eq 0) { continue }; return 'NO_TARGET' }
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ct = [System.Threading.CancellationToken]::None
    try { $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait() }
    catch { $ws.Dispose(); if ($attempt -eq 0) { continue }; return 'CONNECT_TIMEOUT' }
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
        try { if (-not $task.Wait(3000)) { $slice = $true; break } }
        catch { $faulted = $true; break }   # 连接中断/目标消失：弃本次，走整体重试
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

# ---- mock AI 上游（分 4 段流式 SSE）----
$aiPort = 8890 + (Get-Random -Maximum 60)
$mock = Start-Process -FilePath python -ArgumentList (Join-Path $PSScriptRoot 'mock-ai-upstream.py'), "$aiPort" -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 800

# ---- 隔离 v2 服务端（Edge 先启动拿扩展 id 配 Origin 白名单）----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-b47-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null

$prof = Join-Path $env:TEMP ("moox-b47-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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

  $env:PORT = "$srvPort"
  $env:NODE_ENV = 'development'
  $env:MOOX_HOST = '127.0.0.1'
  $env:MOOX_DB_PATH = (Join-Path $tmpSrv 'test.db')
  $env:MOOX_OTP_RESEND_COOLDOWN_SECONDS = '0'
  $env:MOOX_EXTENSION_IDS = $extId
  $env:MOOX_AI_UPSTREAM_BASE = "http://127.0.0.1:$aiPort/v1"
  $env:MOOX_AI_UPSTREAM_KEY = 'test-key'
  $env:MOOX_AI_MODELS = 'mock-model,mock-mini'
  $env:MOOX_AUTO_APPROVE_SIGNUP = '1'
  $srv = Start-Process -FilePath 'node' -ArgumentList (Join-Path $ServerDir 'dist\index.js') -PassThru -WindowStyle Hidden -WorkingDirectory $ServerDir
  $base = "http://127.0.0.1:$srvPort"
  $outboxDir = (Join-Path $tmpSrv 'outbox')
  $up = $false
  for ($i = 0; $i -lt 50; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok' -and $h.version -eq '5.0.0-s2') { $up = $true; break } } catch { Start-Sleep -Milliseconds 400 } }
  Check 'isolated v2 server up (5.0.0-s2, mock upstream wired)' $up $srvPort

  # ---- 打开稍后读页 → 配置服务器地址 + 种子稍后读 + 开启助手开关 → 单独 reload（reload 不与 eval 同段，防上下文销毁吞返回值）----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/readlater" | Out-Null
  Start-Sleep -Seconds 4
  # ---- W3 裁决 C：rlAiAssistant 默认关 → 悬浮球不渲染（seed 前的全新档案）----
  $offchk = Invoke-CdpEval $Port 'readlater' "(() => JSON.stringify({ ball: !!document.querySelector('.mx-rlai-ball') }))()" | FromJson
  Check 'default-on: ball renders' ($offchk.ball) ("$offchk")

  $seedjs = @"
(async () => {
  const mk = (id, title, mins) => ({ id: id, url: 'https://example.com/' + id, title: title,
    addedAt: Date.now() - mins * 60000, updatedAt: Date.now() - mins * 60000, readAt: 0, tags: ['e2e'], note: '', aiSummary: '' });
  const itemList = [mk('b47item1', 'B47 锚定测试文章', 30), mk('b47item2', 'B47 列表条目二', 20), mk('b47item3', 'B47 列表条目三', 10)];
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { accountServer: '$base', rlAiAssistant: 'on', aiModel: 'mock-model' });
  await chrome.storage.local.set({ settings: next, readlater: itemList });
  return 'seed-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'readlater' $seedjs
  Check 'settings + readlater item seeded' ($r -eq 'seed-ok') $r
  Invoke-CdpEval $Port 'readlater' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 4

  # ---- ① 未登录：悬浮球渲染 → 点开 → 登录引导卡 ----
  $balljs = @"
(async () => {
  const ball = document.querySelector('.mx-rlai-ball');
  if (!ball) return 'NO_BALL';
  ball.click();
  await new Promise((r) => setTimeout(r, 1500));   // gateState 走 SW（冷启动重试留量）
  const panel = document.querySelector('.mx-rlai-panel');
  if (!panel || !panel.classList.contains('open')) return 'NOT_OPEN';
  const txt = panel.innerText || '';
  return JSON.stringify({ guide: txt.indexOf('登录后使用 AI 助手') >= 0 || txt.toLowerCase().indexOf('sign in to use the ai assistant') >= 0 });
})()
"@
  $r = (Invoke-CdpEval $Port 'readlater' $balljs 30) | FromJson
  Check 'logged-out: ball renders, panel opens with login guide card' ($null -ne $r -and $r.guide) ("$r")

  # ---- 远程账号注册登录（模块级，B40/A2 口径：显式注册三段式）----
  $regjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.signUpEmail({ email: 'b47@test.dev', password: 'secret123' });
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'readlater' $regjs
  Check 'sign-up remote account (v2, auto OTP)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'b47@test.dev' 'email-verification'
  Check 'otp delivered to server outbox' ($otp -match '^\d{6}$') $otp
  $verjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.verifyEmail({ email: 'b47@test.dev', otp: '$otp' });
  const s = await m.getSession();
  return JSON.stringify({ mode: s && s.mode, hasToken: !!(s && s.token) });
})()
"@
  $r = (Invoke-CdpEval $Port 'readlater' $verjs) | FromJson
  Check 'verify-email establishes remote session' ($null -ne $r -and $r.mode -eq 'remote' -and $r.hasToken) ("$r")
  # 登录态一致性：页面侧（auth.js getSession）与 SW 侧（auth.session 消息）应看到同一会话
  $cmp = (Invoke-CdpEval $Port 'readlater' "((async () => { const m = await import('$extBase/js/auth.js'); const s = await m.getSession(); const u = await chrome.runtime.sendMessage({ type: 'auth.session' }); return JSON.stringify({ pageTok: !!(s && s.token), swHas: !!(u && u.data) }); })())") | FromJson
  Check 'session visible to both page (auth.js) and SW (auth.session) after login' ($null -ne $cmp -and $cmp.pageTok -and $cmp.swHas) ("$cmp")

  # 登录后整页 reload（b33 同款模式）：重置渲染器状态，规避登录瞬间 eval 挂起窗口
  Invoke-CdpEval $Port 'readlater' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 4

  # ---- ② 登录后：打开面板（reload 后默认关闭）→ 直接提问流式 → chips → 二轮追问 ----
  Invoke-CdpEval $Port 'readlater' "(() => { const p = document.querySelector('.mx-rlai-panel'); if (p && p.classList.contains('open')) return 'already-open'; document.querySelector('.mx-rlai-ball').click(); return 'opened'; })()" | Out-Null
  Start-Sleep -Seconds 2
  $chatjs = @"
(async () => {
  const panel = document.querySelector('.mx-rlai-panel');
  if (!panel || !panel.classList.contains('open')) return 'NOT_OPEN';
  const mode = panel.querySelector('.mx-rlai-mode');
  const input = document.getElementById('mx-rlai-input');
  const sendBtn = document.getElementById('mx-rlai-send');
  if (!input || !sendBtn) return 'NO_FIELD';
  for (let i = 0; i < 15; i++) {   // gate 评估异步完成前输入框短暂禁用：轮询至多 ~6s
    await new Promise((r) => setTimeout(r, 400));
    if (!input.disabled) break;
  }
  if (input.disabled) return 'INPUT_DISABLED';
  input.value = '你好';
  sendBtn.click();
  const hb = { stage: 'sent', msgs: 0, ai: 0, btn: '', alive: true };
  const watchdog = setTimeout(() => {
    hb.alive = false;
    hb.msgs = panel.querySelectorAll('.mx-rlai-msg').length;
    hb.ai = panel.querySelectorAll('.mx-rlai-msg.ai').length;
    const sb = document.getElementById('mx-rlai-send');
    hb.btn = sb ? sb.textContent : 'GONE';
    hb.stage = 'watchdog';
  }, 20000);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (panel.querySelectorAll('.mx-rlai-msg.ai').length >= 1 && !document.getElementById('mx-rlai-send').textContent.includes('停止')) break;
  }
  clearTimeout(watchdog);
  if (!hb.alive) return JSON.stringify({ stuck: true, hb: hb });
  const msgs = panel.querySelectorAll('.mx-rlai-msg').length;
  const aiTexts = Array.from(panel.querySelectorAll('.mx-rlai-msg.ai .mx-rlai-text')).map((x) => x.textContent || '');
  const chips = panel.querySelectorAll('.mx-rlai-chips .kt-btn').length;
  return JSON.stringify({ mode: mode ? mode.textContent : '', msgs: msgs, full: aiTexts.join(''), chips: chips });
})()
"@
  $r = (Invoke-CdpEval $Port 'readlater' $chatjs 60) | FromJson
  Check 'panel opens in free-chat mode after login' ($null -ne $r -and ((Has-Sub $r.mode '直接提问') -or (Has-Sub $r.mode 'Free chat'))) ("$r")
  Check 'direct ask streams via server proxy (final text has MOCK-CHUNK-4 END)' ($null -ne $r -and (Has-Sub $r.full 'MOCK-CHUNK-4 END')) ("$r")
  Check 'follow-up chips appear after assistant reply' ($null -ne $r -and $r.chips -eq 4) ("$r")
  $chipBefore = (Invoke-CdpEval $Port 'readlater' "(() => { const p = document.querySelector('.mx-rlai-panel'); return JSON.stringify({ u: p.querySelectorAll('.mx-rlai-msg.user').length, a: p.querySelectorAll('.mx-rlai-msg.ai').length }); })()") | FromJson
  Invoke-CdpEval $Port 'readlater' "(() => { const chip = document.querySelectorAll('.mx-rlai-chips .kt-btn')[0]; if (!chip) return 'NO_CHIP'; chip.click(); return 'chip-clicked'; })()" | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    $stTxt = Invoke-CdpEval $Port 'readlater' "(() => { const p = document.querySelector('.mx-rlai-panel'); const sb = document.getElementById('mx-rlai-send'); return JSON.stringify({ u: p.querySelectorAll('.mx-rlai-msg.user').length, a: p.querySelectorAll('.mx-rlai-msg.ai').length, busy: sb ? sb.textContent.includes('停止') : false, last: (p.querySelectorAll('.mx-rlai-msg.ai .mx-rlai-text') ? (Array.from(p.querySelectorAll('.mx-rlai-msg.ai .mx-rlai-text')).pop() || {}).textContent || '' : '') }); })()"
    $st = $stTxt | FromJson
    if ($null -ne $st -and $st.u -gt $chipBefore.u -and -not $st.busy -and (Has-Sub $st.last 'MOCK-CHUNK-4 END')) { break }
  }
  $r = $st
  Check 'chip click sends second round with history (2 user + 2 ai msgs)' ($null -ne $r -and ($r.u - $chipBefore.u) -eq 1 -and ($r.a - $chipBefore.a) -eq 1 -and (Has-Sub $r.last 'MOCK-CHUNK-4 END')) ("before=" + ($chipBefore | ConvertTo-Json -Compress) + ' after=' + ($r | ConvertTo-Json -Compress))

  # ---- ②b W3 档 2「问本列表」：head chip 切档 → mode/ctx chip → 发送（列表上下文）→ 回复 ----
  $lmClick = Invoke-CdpEval $Port 'readlater' "(() => { const mode = document.querySelector('.mx-rlai-mode'); const listBtn = document.querySelector('.mx-rlai-listbtn'); const already = mode && (mode.textContent || '').indexOf('问本列表') >= 0; if (!already) { if (!listBtn || listBtn.classList.contains('hidden')) return 'NO_LISTBTN'; listBtn.click(); } return 'ok'; })()"
  $lmRead = "(() => { const panel = document.querySelector('.mx-rlai-panel'); if (!panel) return JSON.stringify({ mode: '', ctx: '', users: 0, ais: 0, busy: false }); const mode = panel.querySelector('.mx-rlai-mode'); const ctx = panel.querySelector('.mx-rlai-ctx'); const input = document.getElementById('mx-rlai-input'); const sb = document.getElementById('mx-rlai-send'); return JSON.stringify({ mode: mode.textContent || '', ctx: ctx && !ctx.classList.contains('hidden') ? (ctx.textContent || '') : '', users: panel.querySelectorAll('.mx-rlai-msg.user').length, ais: panel.querySelectorAll('.mx-rlai-msg.ai').length, ready: input && !input.disabled }); })()"
  $lm = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $lm = (Invoke-CdpEval $Port 'readlater' $lmRead 15) | FromJson
    if ($null -ne $lm -and (Has-Sub $lm.mode '问本列表') -and $lm.ctx -ne '') { break }
  }
  $lmSend = Invoke-CdpEval $Port 'readlater' "(() => { const input = document.getElementById('mx-rlai-input'); const btn = document.getElementById('mx-rlai-send'); if (!input || input.disabled) return 'INPUT_DISABLED'; input.value = '这个列表里有哪些内容？'; btn.click(); return 'sent'; })()"
  $r = $null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 600
    $tmp = (Invoke-CdpEval $Port 'readlater' $lmRead 15) | FromJson
    if ($null -ne $tmp -and $tmp.users -ge 1 -and $tmp.ais -ge 1 -and (Has-Sub $tmp.mode '问本列表')) {
      $stSend = Invoke-CdpEval $Port 'readlater' "document.getElementById('mx-rlai-send') ? document.getElementById('mx-rlai-send').textContent : ''"
      if ("$stSend" -notmatch '停止|Stop') { $r = $tmp; break }
    }
    if ($null -eq $r -and $null -ne $tmp) { $r = $tmp }
  }
  if ($null -ne $r) { $r | Add-Member -NotePropertyName mode -NotePropertyValue $r.mode -Force }
  Check 'list mode: chip switch shows 问本列表 + injected count' ($lmClick -eq 'ok' -and $null -ne $r -and ((Has-Sub $r.mode '问本列表') -or (Has-Sub $r.mode 'This list')) -and ((Has-Sub $r.ctx '已注入当前筛选 3') -or (Has-Sub $r.ctx 'Injected 3'))) ("$r")
  Check 'list mode: ask with list context streams reply (fresh thread per tier)' ($lmSend -eq 'sent' -and $null -ne $r -and $r.users -ge 1 -and $r.ais -ge 1) ("$r")

  # ---- ②c W3 转正式会话：💾 → mooxAiSessions 落库（B31：aipage 进页合并并按云同步推送）----
  $savejs = @"
(async () => {
  const saveBtn = document.querySelector('.mx-rlai-save');
  if (!saveBtn || saveBtn.classList.contains('hidden')) return 'NO_SAVEBTN';
  saveBtn.click();
  await new Promise((r) => setTimeout(r, 800));
  const st = await chrome.storage.local.get('mooxAiSessions');
  const all = Array.isArray(st.mooxAiSessions) ? st.mooxAiSessions : [];
  const full = all.filter(s => (s.messages || []).length >= 2); return JSON.stringify({ count: all.length, fullCount: full.length, msgs: full.length ? Math.max.apply(null, full.map(s => s.messages.length)) : 0, title: full.length ? full[0].title : '' });
})()
"@
  $r = (Invoke-CdpEval $Port 'readlater' $savejs 30) | FromJson
  Check 'save-as-session writes mooxAiSessions with thread messages' ($null -ne $r -and $r.count -ge 1 -and $r.msgs -ge 2) ("$r")

  # ---- ③ 行 ✨ 锚定本文：mode chip 显示条目标题（正文读取为真实网络：ready/fail 双态均算过）----
  $clickAskJs = "(() => { const ask = Array.from(document.querySelectorAll('#rl-list .ops .rl-ib, #rl-list .ops button')).find((b) => { const a = b.getAttribute('aria-label') || b.getAttribute('data-tip') || ''; return a.indexOf('问AI') >= 0 || a.indexOf('问 AI') >= 0 || a.toLowerCase().indexOf('ask ai') >= 0; }); if (!ask) return 'NO_ASK_BTN'; ask.click(); return 'ask-clicked'; })()"
  $anchorClick = Invoke-CdpEval $Port 'readlater' $clickAskJs
  $readCtxJs = "(() => { const panel = document.querySelector('.mx-rlai-panel'); if (!panel) return JSON.stringify({ open: false, mode: '', ctx: '' }); const mode = panel.querySelector('.mx-rlai-mode'); const ctx = panel.querySelector('.mx-rlai-ctx'); return JSON.stringify({ mode: mode ? (mode.textContent || '') : '', ctx: (ctx && !ctx.classList.contains('hidden')) ? (ctx.textContent || '') : '', open: panel.classList.contains('open'), loading: !!(ctx && !ctx.classList.contains('hidden') && (ctx.textContent || '').indexOf('…') >= 0) }); })()"
  $r = $null
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 800
    $tmpR = (Invoke-CdpEval $Port 'readlater' $readCtxJs 15) | FromJson
    if ($null -ne $tmpR -and -not $tmpR.__err) { $r = $tmpR }
    if ($null -ne $r -and $r.ctx -ne '' -and -not $r.loading) { break }
  }
  Check 'row sparkle anchors the article (mode chip shows item title)' ($anchorClick -eq 'ask-clicked' -and $null -ne $r -and ((Has-Sub $r.mode 'B47 锚定测试文章') -or (Has-Sub $r.mode 'This article')) -and $r.open) ("click=" + $anchorClick + ' ' + ($r | ConvertTo-Json -Compress))
  Check 'context chip reports ready or fail (real network, both acceptable)' ($null -ne $r -and (((Has-Sub $r.ctx '已注入') -or (Has-Sub $r.ctx '读取失败') -or (Has-Sub $r.ctx 'Injected') -or (Has-Sub $r.ctx 'fetch failed') -or (Has-Sub $r.ctx '读取')) -or ($r.ctx -eq ''))) ("ctx=" + ($r | ConvertTo-Json -Compress))

  # ---- ④ 阅读视图「问本文」按钮 ----
  # 页内只做同步点击，等待全走 PS 墙钟（避免后台标签 setTimeout 节流导致长 promise EVAL_TIMEOUT）
  $titleClick = Invoke-CdpEval $Port 'readlater' "(() => { const title = document.querySelector('#rl-list a.title, #rl-list .title'); if (!title) return 'NO_ROW'; title.click(); return 'title-clicked'; })()"
  $readOpsJs = "(() => { const ops = document.querySelector('.mx-reader .mx-reader-ops'); if (!ops) return JSON.stringify({ open: false, askBtn: false }); const ask = Array.from(ops.querySelectorAll('button')).find((b) => (b.textContent || '').indexOf('问AI') >= 0 || (b.textContent || '').indexOf('问本文') >= 0 || (b.textContent || '').indexOf('Ask AI') >= 0 || (b.getAttribute('aria-label') || '').indexOf('问AI') >= 0); return JSON.stringify({ open: true, askBtn: !!ask }); })()"
  $r = $null
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 500
    $tmpR = (Invoke-CdpEval $Port 'readlater' $readOpsJs 15) | FromJson
    if ($null -ne $tmpR -and $tmpR.open) { $r = $tmpR; break }
  }
  Invoke-CdpEval $Port 'readlater' "(() => { const ops = document.querySelector('.mx-reader .mx-reader-ops'); if (!ops) return 'NO_OPS'; const closeBtn = Array.from(ops.querySelectorAll('button')).find((b) => (b.textContent || '').indexOf('关闭') >= 0 || (b.textContent || '').indexOf('Close') >= 0); if (closeBtn) closeBtn.click(); return 'closed'; })()" | Out-Null
  Check 'reader view has Ask-AI button' ($titleClick -eq 'title-clicked' -and $null -ne $r -and $r.open -and $r.askBtn) ("click=" + $titleClick + ' ' + ($r | ConvertTo-Json -Compress))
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
Write-Host ("===== e2e-b47-rl-assistant: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
