# Moox E2E：B31 AI 会话云端同步全链路（借鉴 Open WebUI 服务端会话库）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b31-aicloud.ps1 [-Port 9531]
# 流程: 隔离服务端 + mock AI 上游 -> 远程账号注册 + aiCloudSync 开 -> 助手页发消息 ->
#       断言会话自动上云（服务端 GET）-> 删除会话联动云端消失（墓碑）->
#       模拟第二设备推入云端会话 + 清本地 -> 重载后从云端合并渲染。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [string]$ServerDir = '',
  [int]$Port = 9531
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
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET)') { Write-Host ("RAW-BAD-JSON: " + $s); return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { Write-Host ("RAW-NON-JSON: " + $s + " ERR=" + $_.Exception.Message); return [pscustomobject]@{ __err = $s } } } }

function Read-OutboxOtp([string]$OutboxDir, [string]$Email, [string]$Type) {
  $day = (Get-Date).ToUniversalTime().ToString('yyyyMMdd')
  $f = Join-Path $OutboxDir ("{0}.json" -f $day)
  if (-not (Test-Path $f)) { return '' }
  $arr = Get-Content $f -Raw | FromJson
  $hit = $arr | Where-Object { $_.email -eq $Email -and $_.type -eq $Type } | Select-Object -Last 1
  if ($hit) { return $hit.otp } else { return '' }
}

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

# ---- mock AI 上游（/v1/chat/completions 流式）----
$aiPort = 8890 + (Get-Random -Maximum 60)
$mock = Start-Process -FilePath python -ArgumentList (Join-Path $PSScriptRoot 'mock-ai-upstream.py'), "$aiPort" -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 800

# ---- 隔离 v2 服务端（需先拿扩展 id 配 Origin 白名单，故 Edge 先启动）----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-aicloud-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null

$prof = Join-Path $env:TEMP ("moox-aicloud-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  $extBase = "chrome-extension://$extId"

  # v2 服务端：mock 上游透传（AI 域走服务端代理，v5 无客户端直连）+ 扩展 Origin 白名单
  $env:PORT = "$srvPort"
  $env:NODE_ENV = 'development'
  $env:MOOX_HOST = '127.0.0.1'
  $env:MOOX_DB_PATH = (Join-Path $tmpSrv 'test.db')
  $env:MOOX_OTP_RESEND_COOLDOWN_SECONDS = '0'
  $env:MOOX_EXTENSION_IDS = $extId
  $env:MOOX_AI_UPSTREAM_BASE = "http://127.0.0.1:$aiPort/v1"
  $env:MOOX_AI_UPSTREAM_KEY = 'test-key'
  $env:MOOX_AI_MODELS = 'mock-model'
  $env:MOOX_AUTO_APPROVE_SIGNUP = '1'
  $srv = Start-Process -FilePath 'node' -ArgumentList (Join-Path $ServerDir 'dist\index.js') -PassThru -WindowStyle Hidden -WorkingDirectory $ServerDir
  $base = "http://127.0.0.1:$srvPort"
  $outboxDir = (Join-Path $tmpSrv 'outbox')
  $up = $false
  for ($i = 0; $i -lt 50; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok' -and $h.version -eq '5.0.0-s2') { $up = $true; break } } catch { Start-Sleep -Milliseconds 400 } }
  Check 'isolated v2 server up (5.0.0-s2, mock upstream wired)' $up $srvPort

  # ---- 设置：远程服务器 + AI 连接 + 会话云同步开关 ----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/account" | Out-Null
  Start-Sleep -Seconds 2
  $setjs = @"
(async () => {
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, {
    accountServer: '$base',
    aiModel: 'mock-model',
    aiCloudSync: 'on'
  });
  await chrome.storage.local.set({ settings: next });
  return 'settings-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $setjs
  Check 'settings: server + ai + cloudSync on' ($r -eq 'settings-ok') $r

  $regjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.signUpEmail({ email: 'aicloud@test.dev', password: 'secret123' });
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $regjs
  Check 'sign-up remote account (v2, auto OTP)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'aicloud@test.dev' 'email-verification'
  Check 'otp delivered to server outbox' ($otp -match '^\d{6}$') $otp
  $verjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.verifyEmail({ email: 'aicloud@test.dev', otp: '$otp' });
  const s = await m.getSession();
  return JSON.stringify({ mode: s && s.mode, hasToken: !!(s && s.token) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $verjs) | FromJson
  Check 'verify-email establishes session' ($r.mode -eq 'remote' -and $r.hasToken) ($r | ConvertTo-Json -Compress)

  # ---- 助手页：发一条消息（云端同步开启）----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/ai" | Out-Null
  Start-Sleep -Seconds 2
  Invoke-CdpEval $Port 'ai' "(() => { const ta = document.getElementById('ai-input'); if (!ta) return 'NO_INPUT'; ta.value = '云端同步会话测试'; ta.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('ai-sendbtn').click(); return 'sent'; })()" | Out-Null
  Start-Sleep -Seconds 2
  $fin = Invoke-CdpEval $Port 'ai' "(() => { const m = Array.from(document.querySelectorAll('#ai-log .msg.assistant')).pop(); const t = m ? m.querySelector('.ai-msgtext') : null; return t ? t.textContent : ''; })()"
  $aiLog = Invoke-CdpEval $Port 'ai' "(() => { const l = document.getElementById('ai-log'); const g = document.getElementById('ai-setup-guide'); return 'log=' + (l ? l.innerText.slice(0, 150) : 'NO_LOG') + ' guide=' + (g ? g.innerText.slice(0, 150) : 'none') + ' sendDisabled=' + (document.getElementById('ai-sendbtn') ? document.getElementById('ai-sendbtn').disabled : 'nobtn'); })()"
  Check 'assistant replied via mock upstream' ("$fin" -eq 'MOCK-CHUNK-1 MOCK-CHUNK-2 MOCK-CHUNK-3 MOCK-CHUNK-4 END') "fin=[$fin] log=[$aiLog]"

  # 推送去抖 900ms + 余量，等待会话上云
  Start-Sleep -Milliseconds 2500
  $cloud = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions?full=1', { headers: { Authorization: 'Bearer ' + sess.token } });
    const data = await res.json();
    return JSON.stringify({ status: res.status, n: (data.sessions || []).length,
      title: data.sessions && data.sessions[0] ? data.sessions[0].title : '',
      msgs: data.sessions && data.sessions[0] ? data.sessions[0].messages.length : 0 });
  })())" | FromJson
  Check 'session auto-pushed to cloud' ($cloud.status -eq 200 -and $cloud.n -eq 1 -and $cloud.title -eq '云端同步会话测试' -and $cloud.msgs -eq 2) ($cloud | ConvertTo-Json -Compress)

  # ---- 删除会话：联动云端删除（墓碑）----
  $delBtnAct = Invoke-CdpEval $Port 'ai' "(async () => { const item = Array.from(document.querySelectorAll('.ai-sesslist > div, #ai-sesslist > *')).find(x => (x.textContent || '').includes('云端同步会话测试')) || document.querySelector('.ai-sess-more')?.closest('div'); const more = item ? (item.querySelector('.ai-sess-more') || (item.classList.contains('ai-sess-more') ? item : null)) : null; if (!more) return 'NO_MORE'; more.click(); await new Promise(r => setTimeout(r, 250)); const del = document.querySelector('.ai-sess-menu:not([hidden]) .ai-sess-menu-item.danger'); if (!del) return 'NO_DEL_ITEM'; del.click(); return 'clicked'; })()"
  Start-Sleep -Milliseconds 500
  $delDlgAct = Invoke-CdpEval $Port 'ai' "(() => { const ok = document.querySelector('.mx-dialog-btns .kt-btn.danger'); if (!ok) return 'NO_DIALOG'; ok.click(); return 'confirmed'; })()"
  Start-Sleep -Milliseconds 1500
  $del = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions?full=1', { headers: { Authorization: 'Bearer ' + sess.token } });
    const data = await res.json();
    const local = (await chrome.storage.local.get('mooxAiTombstones')).mooxAiTombstones || {};
    return JSON.stringify({ cloudN: (data.sessions || []).length, tombs: Object.keys(local).length });
  })())" | FromJson
  Check 'delete session syncs cloud (tombstone + DELETE)' ($delBtnAct -eq 'clicked' -and $delDlgAct -eq 'confirmed' -and $del.cloudN -eq 0 -and $del.tombs -ge 1) ($del | ConvertTo-Json -Compress)

  # ---- 模拟第二设备：云端推入会话 + 清空本地 -> 重载从云端合并 ----
  $push = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions/e2ecloud999', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + sess.token, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title: '来自另一台设备', updatedAt: Date.now(), messages: [ { role: 'user', content: '第二设备的问题' }, { role: 'assistant', content: '第二设备的回答' } ] }) });
    await chrome.storage.local.remove('mooxAiSessions');
    return JSON.stringify({ push: res.status });
  })())" | FromJson
  Check 'second device pushed session to cloud' ($push.push -eq 200) ($push | ConvertTo-Json -Compress)

  Invoke-CdpEval $Port 'ai' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $merge = Invoke-CdpEval $Port 'ai' "(() => {
    const sel = document.getElementById('ai-sesssel');
    if (!sel) return 'NO_SEL';
    const opts = Array.from(sel.options).map(o => o.textContent);
    return JSON.stringify({ titles: opts, has: opts.includes('来自另一台设备') });
  })()" | FromJson
  Check 'cloud session merged back after reload' ($merge.has) ($merge | ConvertTo-Json -Compress)

  # 云端会话正文可渲染（选中后消息出现）
  $msgs = Invoke-CdpEval $Port 'ai' "((async () => {
    const sel = document.getElementById('ai-sesssel');
    const opt = Array.from(sel.options).find(o => o.textContent === '来自另一台设备');
    sel.value = opt.value; sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 300));
    return JSON.stringify({ n: document.querySelectorAll('#ai-log .msg').length });
  })())" | FromJson
  Check 'merged cloud session messages render' ($msgs.n -eq 2) ($msgs | ConvertTo-Json -Compress)

  # ---- B32：SSE 实时跟随（不重载）+ 跨用户数据隔离 ----
  Invoke-CdpEval $Port 'ai' "(() => { window.__b32alive = 1; return 'marked'; })()" | Out-Null
  $live = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions/e2elive777', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + sess.token, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title: '实时跟随会话', updatedAt: Date.now(), messages: [ { role: 'user', content: '来自设备B' } ] }) });
    return JSON.stringify({ put: res.status });
  })())" | FromJson
  Check 'second device live push ok' ($live.put -eq 200) ($live | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 4   # SSE ai 域通知 → SW 防抖 800ms → 页面防抖 300ms → 拉取合并
  $follow = Invoke-CdpEval $Port 'ai' "(() => {
    const sel = document.getElementById('ai-sesssel');
    const opts = Array.from(sel.options).map(o => o.textContent);
    return JSON.stringify({ has: opts.includes('实时跟随会话'), alive: !!window.__b32alive });
  })()" | FromJson
  Check 'sse live follow without reload' ($follow.has -and $follow.alive) ($follow | ConvertTo-Json -Compress)

  # 数据隔离：另一用户 PUT 同 id 会话 → 不进我的空间、页面无感知
  # v2 注册 B 用户：sign-up（token=null）→ outbox 取码 → verify 拿 Bearer（枚举保护下无直达注册令牌）
  $regB = Invoke-RestMethod -Method Post -Uri "$base/api/v2/auth/sign-up/email" -ContentType 'application/json; charset=utf-8' -Headers @{ Origin = $base } -Body ([System.Text.Encoding]::UTF8.GetBytes('{"email":"other-user@test.dev","password":"secret123","name":"Other"}'))
  Start-Sleep -Seconds 1
  $otpB = Read-OutboxOtp $outboxDir 'other-user@test.dev' 'email-verification'
  $verB = Invoke-RestMethod -Method Post -Uri "$base/api/v2/auth/email-otp/verify-email" -ContentType 'application/json; charset=utf-8' -Headers @{ Origin = $base } -Body (('{"email":"other-user@test.dev","otp":"' + $otpB + '"}'))
  Check 'B-user otp resolved' ($otpB -match '^\d{6}$') $otpB
  Check 'B-user verify token issued' ($verB.token) ($verB | ConvertTo-Json -Compress)
  # 跨用户同 id 隔离：ai_sessions 复合主键 (user_id,id)（迁移 0002 修复波次 V 上报的
  # 全局单列 id 缺陷——修复前第二用户 PUT 同 id 触发 SQLITE_CONSTRAINT 500，当时临时
  # 改用不同 id 断言；现恢复原始语义：B 用户 PUT 与 A 相同的会话 id，应 200 且互不可见）。
  $putB = Invoke-RestMethod -Method Put -Uri "$base/api/v2/ai/sessions/e2elive777" -Headers @{ Authorization = 'Bearer ' + $verB.token } -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes('{"title":"B-IMPOSTOR","updatedAt":9999999999999,"messages":[]}'))
  Check 'B-user PUT same session id accepted (composite PK, migration 0002)' ($putB.saved -eq $true) ($putB | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 3
  $iso = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions?full=1', { headers: { Authorization: 'Bearer ' + sess.token } });
    const data = await res.json();
    const target = (data.sessions || []).find(s => s.id === 'e2elive777');
    return JSON.stringify({ title: target ? target.title : '', opts: Array.from(document.getElementById('ai-sesssel').options).map(o => o.textContent) });
  })())" | FromJson
  Check 'per-user isolation: other user cannot touch my session' ($iso.title -eq '实时跟随会话' -and -not ($iso.opts -contains 'B-IMPOSTOR')) ($iso | ConvertTo-Json -Compress)

  # ---- B36：删除传播：会话被他机删除 → 服务端墓碑 → 本地免重载自动删除（防复活）----
  $b36del = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions/e2elive777', { method: 'DELETE', headers: { Authorization: 'Bearer ' + sess.token } });
    return JSON.stringify({ del: res.status });
  })())" | FromJson
  Check 'B36: cloud session deleted on another device' ($b36del.del -eq 200) ($b36del | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 5   # 删除触发 sse_notify('ai') → SW 防抖 800ms → 页面防抖 300ms → 拉取合并墓碑
  $b36 = Invoke-CdpEval $Port 'ai' "((async () => {
    const st = await chrome.storage.local.get({ mooxAiSessions: [], mooxAiTombstones: {} });
    const sel = document.getElementById('ai-sesssel');
    const opts = sel ? Array.from(sel.options).map(o => o.textContent) : [];
    return JSON.stringify({ ids: st.mooxAiSessions.map(s => s.id), tombs: Object.keys(st.mooxAiTombstones || {}), hasLive: opts.includes('实时跟随会话') });
  })())" | FromJson
  Check 'B36: tombstone propagated -> local copy deleted without reload' (-not ($b36.ids -contains 'e2elive777') -and ($b36.tombs -contains 'e2elive777') -and -not $b36.hasLive) ($b36 | ConvertTo-Json -Compress)

  # ---- 开关关闭：发消息不再上云 ----
  Invoke-CdpEval $Port 'ai' "((async () => {
    const got = await chrome.storage.local.get('settings');
    const next = Object.assign({}, got.settings, { aiCloudSync: 'off' });
    await chrome.storage.local.set({ settings: next });
    return 'off';
  })())" | Out-Null
  Invoke-CdpEval $Port 'ai' "(() => { location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  Invoke-CdpEval $Port 'ai' "(() => { const ta = document.getElementById('ai-input'); ta.value = '本地私有消息'; ta.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('ai-sendbtn').click(); return 'sent'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $off = Invoke-CdpEval $Port 'ai' "((async () => {
    const sess = await (await import('$extBase/js/auth.js')).getSession();
    const res = await fetch('$base/api/v2/ai/sessions?full=1', { headers: { Authorization: 'Bearer ' + sess.token } });
    const data = await res.json();
    return JSON.stringify({ n: (data.sessions || []).length,
      titles: (data.sessions || []).map(s => s.title) });
  })())" | FromJson
  Check 'cloudSync off keeps chats local' ($off.n -eq 1 -and ($off.titles -contains '来自另一台设备') -and -not ($off.titles -contains '本地私有消息')) ($off | ConvertTo-Json -Compress)
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { $mock.Kill() } catch {}
  try { $srv.Kill() } catch {}
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $tmpSrv -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b31-aicloud: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
