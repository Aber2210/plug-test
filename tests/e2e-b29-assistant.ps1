# Moox E2E：B29 AI 助手页全链路（专项，替代原 b12）——v5 契约改造版
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b29-assistant.ps1 [-Port 9530]
# v5 改造（波次 V 遗留 #5 落实；chrome-mock/CDP 与 tests\mock-ai-upstream.py 机制保持不变）：
#   ① 起真服务端（b31/b33 同款隔离骨架）+ 远程账号三段式注册登录（sign-up→outbox 取码→verify）；
#   ② 原「options 设置 aiBaseUrl/aiApiKey 直连 + 连接测试」断言在 v5 语义不成立（AI 全面转服务端
#      代理，v5 无客户端直连），改为等价断言：助手页设置卡「拉取模型列表」→ 模型从 /api/v2/ai/models
#      服务端下发 → 选择并持久化 aiModel；
#   ③ 流式打字机/最终全文/自动命名断言指向 v2 代理 SSE 透传链路（MOOX_AI_UPSTREAM_* 接 mock 上游）；
#   ④ 设置卡/温度持久化、新会话独立、重新生成、发送按钮回闲为纯客户端行为，原样保留。
# 流程: 隔离 v2 服务端 + mock 上游 -> 远程注册登录 -> 助手页：v2 代理 SSE 流式打字机 + 会话标题
#       自动命名 -> 服务端下发模型选择 -> 参数卡温度持久化 -> 新会话独立 -> 重新生成。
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
  # B26 SPA：视图 tab 是 moox.html#/view，无 hash 的主页最短——按 URL 长度升序取首个，避免歧义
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

# ---- mock AI 上游（tests\mock-ai-upstream.py，机制保持：/v1/models + 分 4 段流式 SSE）----
$aiPort = 8890 + (Get-Random -Maximum 60)
$mock = Start-Process -FilePath python -ArgumentList (Join-Path $PSScriptRoot 'mock-ai-upstream.py'), "$aiPort" -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 800

# ---- 隔离 v2 服务端（需先拿扩展 id 配 Origin 白名单，故 Edge 先启动；mock 上游经服务端透传）----
$srvPort = 8812 + (Get-Random -Maximum 80)
$tmpSrv = Join-Path $env:TEMP ("moox-b29-srv-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmpSrv | Out-Null

$prof = Join-Path $env:TEMP ("moox-b29-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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

  # ---- 设置：远程服务器地址（b31 同款；AI 不再直连，模型由服务端下发）----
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
  Check 'settings: account server configured' ($r -eq 'settings-ok') $r

  # ---- 远程账号三段式注册登录（v5 契约：sign-up 自动发码 → outbox 取码 → verify 建会话）----
  $regjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.signUpEmail({ email: 'b29@test.dev', password: 'secret123' });
  return 'signup-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $regjs
  Check 'sign-up remote account (v2, auto OTP)' ($r -eq 'signup-ok') $r
  Start-Sleep -Seconds 1
  $otp = Read-OutboxOtp $outboxDir 'b29@test.dev' 'email-verification'
  Check 'otp delivered to server outbox' ($otp -match '^\d{6}$') $otp
  $verjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  await m.verifyEmail({ email: 'b29@test.dev', otp: '$otp' });
  const s = await m.getSession();
  return JSON.stringify({ mode: s && s.mode, hasToken: !!(s && s.token) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $verjs) | FromJson
  Check 'verify-email establishes session' ($r.mode -eq 'remote' -and $r.hasToken) ($r | ConvertTo-Json -Compress)

  # ---- AI 助手页：先服务端下发模型选择（v5 旅程），再 v2 代理 SSE 流式对话 ----
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/ai" | Out-Null
  # 轮询等待 AI 页就绪
  $ready = 'NO_INPUT'
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    $ready = Invoke-CdpEval $Port 'ai' "(() => document.getElementById('ai-input') ? 'ready' : 'NO_INPUT')()"
    if ($ready -eq 'ready') { break }
  }
  # 设置弹窗（现行 .ai-float-tools 设置图标 -> openAiSettings 模态框 .ai-settings）
  $openSet = Invoke-CdpEval $Port 'ai' "(() => { const b = Array.from(document.querySelectorAll('.ai-float-tools button.mx-ib, .ai-head-ops button.mx-ib')).find(x => { const a = x.getAttribute('aria-label') || ''; return a === '设置' || a === 'Settings'; }); if (!b) return 'NO_SETTINGS_BTN'; b.click(); return 'ok'; })()"
  Start-Sleep -Milliseconds 400
  $setc = Invoke-CdpEval $Port 'ai' "(() => { const c = document.querySelector('.mx-dialog-mask[data-ai-modal] .ai-settings'); if (!c) return 'MISSING_MODAL'; const fields = c.querySelectorAll('.ai-field-btn').length; const temp = c.querySelector('input[type=number]'); const txt = c.textContent || ''; return (fields >= 2 && temp && (txt.includes('温度') || txt.toLowerCase().includes('temperature'))) ? 'open' : 'BAD_MODAL:' + fields + ':' + !!temp; })()"
  Check 'settings card opens with params' ($openSet -eq 'ok' -and "$setc" -eq 'open') ("openBtn=" + $openSet + ' modal=' + $setc)

  # v5 等价断言（原「options aiBaseUrl/aiApiKey 直连 + 连接测试」退役）：模型只能从
  # /api/v2/ai/models 服务端下发列表中选择——点「拉取模型列表」→ aiModelList 落盘。
  # 注意此步骤必须在发消息前完成：客户端默认 aiModel(moox-latest) 不在服务端白名单时
  # 服务端按契约拒绝（400 MODEL_NOT_ALLOWED），选型是 v5 旅程的一部分。
  $fetch = Invoke-CdpEval $Port 'ai' "((async () => {
    const c = document.querySelector('.mx-dialog-mask[data-ai-modal] .ai-settings');
    if (!c) return 'NO_MODAL';
    const b = Array.from(c.querySelectorAll('.ai-field-btn')).find(x => x.textContent.includes('拉取模型') || x.textContent.toLowerCase().includes('fetch model'));
    if (!b) return 'NO_BTN'; b.click();
    await new Promise(r => setTimeout(r, 1500));
    const s = (await chrome.storage.local.get('settings')).settings;
    return JSON.stringify({ list: s.aiModelList || [], hint: Array.from(c.querySelectorAll('.kt-hint')).map(x => x.textContent).join('|') });
  })())" | FromJson
  Check 'models fetched from server /api/v2/ai/models' ($fetch.list -contains 'mock-model' -and $fetch.list -contains 'mock-mini') ($fetch | ConvertTo-Json -Compress)
  # 服务端下发列表驱动选择：切到 mock-mini 并持久化 aiModel
  # 关闭设置弹窗后用模型图标弹层选择 mock-mini（现行 openModelMenu）
  Invoke-CdpEval $Port 'ai' "(() => { const c = document.querySelector('.mx-dialog-mask[data-ai-modal] .ai-setfoot'); const cancel = c && c.querySelector('.kt-btn'); if (cancel) cancel.click(); return 'closed'; })()" | Out-Null
  Start-Sleep -Milliseconds 300
  $selModelAct = Invoke-CdpEval $Port 'ai' "((async () => {
    const mb = Array.from(document.querySelectorAll('.ai-float-tools button.mx-ib, .ai-head-ops button.mx-ib')).find(x => { const a = x.getAttribute('aria-label') || ''; return a === '模型' || a === 'Model'; });
    if (!mb) return 'NO_MODEL_BTN';
    mb.click();
    await new Promise(r => setTimeout(r, 300));
    const item = Array.from(document.querySelectorAll('#ai-modelmenu .ai-popmenu-item')).find(o => o.textContent.replace(/^✓\s*/, '') === 'mock-mini');
    if (!item) return 'NO_OPT';
    item.click();
    await new Promise(r => setTimeout(r, 500));
    return 'ok';
  })())"
  $modelSaved = Invoke-CdpEval $Port 'ai' "((async () => { const s = (await chrome.storage.local.get('settings')).settings; return JSON.stringify({ m: s.aiModel }); })())" | FromJson
  Check 'model selection persisted (server-driven list)' ($selModelAct -eq 'ok' -and $modelSaved.m -eq 'mock-mini') ($modelSaved | ConvertTo-Json -Compress)

  # ---- 发送：v2 代理 SSE 流式（打字机增量来自服务端透传 mock 上游分帧）----
  $sent = 'NO_INPUT'
  for ($i = 0; $i -lt 10; $i++) {
    $sent = Invoke-CdpEval $Port 'ai' "(() => { const ta = document.getElementById('ai-input'); if (!ta) return 'NO_INPUT'; ta.value = '你好'; ta.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('ai-sendbtn').click(); return 'sent'; })()"
    if ($sent -eq 'sent') { break }
    Start-Sleep -Milliseconds 500
  }
  $samples = @()
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 150
    $txt = Invoke-CdpEval $Port 'ai' "(() => { const m = Array.from(document.querySelectorAll('#ai-log .msg.assistant')).pop(); const t = m ? m.querySelector('.ai-msgtext') : null; return t ? t.textContent : ''; })()"
    $samples += $txt
  }
  $grew = ($samples | Where-Object { $_ -ne ($samples | Select-Object -First 1) }).Count
  Check 'assistant streaming typewriter observed (v2 proxy SSE)' ($grew -ge 2 -and ($samples | Where-Object { $_ -like 'MOCK-CHUNK*' }).Count -ge 2) ($samples -join ' // ')
  $fin = Invoke-CdpEval $Port 'ai' "(() => { const m = Array.from(document.querySelectorAll('#ai-log .msg.assistant')).pop(); const t = m ? m.querySelector('.ai-msgtext') : null; const e = Array.from(document.querySelectorAll('#ai-log .msg.error')).pop(); return (t ? t.textContent : '') + (e ? ' [ERR:' + e.textContent + ']' : ''); })()"
  Check 'assistant final full text' ("$fin" -eq 'MOCK-CHUNK-1 MOCK-CHUNK-2 MOCK-CHUNK-3 MOCK-CHUNK-4 END') $fin
  $title = Invoke-CdpEval $Port 'ai' "(() => { const sel = document.getElementById('ai-sesssel'); return sel.options[sel.selectedIndex].textContent; })()"
  Check 'session auto-titled from first message' ("$title" -eq '你好') $title

  # 温度持久化（设置模态框内 input[type=number] 温度项，改后点「保存」落盘）
  $tempAct = Invoke-CdpEval $Port 'ai' "((async () => {
    const sb = Array.from(document.querySelectorAll('.ai-float-tools button.mx-ib, .ai-head-ops button.mx-ib')).find(x => { const a = x.getAttribute('aria-label') || ''; return a === '设置' || a === 'Settings'; });
    if (!sb) return 'NO_SETTINGS_BTN';
    sb.click();
    await new Promise(r => setTimeout(r, 400));
    const c = document.querySelector('.mx-dialog-mask[data-ai-modal] .ai-settings');
    if (!c) return 'NO_MODAL';
    const num = c.querySelector('input[type=number]');
    const save = c.querySelector('.ai-setfoot .kt-btn.primary');
    if (!num || !save) return 'NO_TEMP_OR_SAVE';
    num.value = '0.3'; num.dispatchEvent(new Event('input', {bubbles:true})); num.dispatchEvent(new Event('change', {bubbles:true}));
    save.click();
    await new Promise(r => setTimeout(r, 500));
    return 'ok';
  })())"
  Start-Sleep -Milliseconds 400
  $tempSaved = Invoke-CdpEval $Port 'ai' "((async () => { const s = (await chrome.storage.local.get('settings')).settings; return JSON.stringify({ t: s.aiTemperature }); })())" | FromJson
  Check 'temperature persisted' ($tempAct -eq 'ok' -and $tempSaved.t -eq 0.3) ("act=" + $tempAct + ' ' + ($tempSaved | ConvertTo-Json -Compress))

  # 重新生成：点最后一条 assistant 的 ↻（v2 代理链路重答，断言全文不变）
  Invoke-CdpEval $Port 'ai' "(() => { const ops = Array.from(document.querySelectorAll('#ai-log .msg.assistant .ai-msgops .kt-btn')).find(b => b.textContent === '↻'); if (!ops) return 'NO_REGEN'; ops.click(); return 'clicked'; })()" | Out-Null
  Start-Sleep -Milliseconds 1500
  $regen = Invoke-CdpEval $Port 'ai' "((async () => { const st = await chrome.storage.local.get('mooxAiSessions'); const s = st.mooxAiSessions[0]; return JSON.stringify({ n: s.messages.length, lastRole: s.messages[s.messages.length - 1].role, last: s.messages[s.messages.length - 1].content }); })())" | FromJson
  Check 'regenerate re-answers (still 2 msgs)' ($regen.n -eq 2 -and $regen.lastRole -eq 'assistant' -and "$($regen.last)" -eq 'MOCK-CHUNK-1 MOCK-CHUNK-2 MOCK-CHUNK-3 MOCK-CHUNK-4 END') ($regen | ConvertTo-Json -Compress)

  # 新会话独立性
  Invoke-CdpEval $Port 'ai' "(() => { const b = Array.from(document.querySelectorAll('.ai-newbtn, .kt-toolbar .kt-btn')).find(x => x.textContent.includes('新对话') || x.textContent.toLowerCase().includes('new chat')); b.click(); return 'ok'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  $sess2 = Invoke-CdpEval $Port 'ai' "((async () => { const st = await chrome.storage.local.get('mooxAiSessions'); return JSON.stringify({ count: st.mooxAiSessions.length, empty: st.mooxAiSessions[0].messages.length === 0 }); })())" | FromJson
  Check 'new session created and independent' ($sess2.count -eq 2 -and $sess2.empty) ($sess2 | ConvertTo-Json -Compress)

  # 停止按钮在空闲时显示「发送」
  $idleBtn = Invoke-CdpEval $Port 'ai' "(() => { const b = document.getElementById('ai-sendbtn'); return b.textContent.includes('发送') || b.textContent.toLowerCase().includes('send') ? 'idle' : 'WRONG:' + b.textContent; })()"
  Check 'send button back to idle' ("$idleBtn" -eq 'idle') $idleBtn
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
Write-Host ("===== e2e-b29-assistant: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
