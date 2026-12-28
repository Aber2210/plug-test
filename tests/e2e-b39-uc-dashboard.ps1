# Moox E2E：B39 用户中心数据看板改版（mock 契约冒烟，b33 harness 模式）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b39-uc-dashboard.ps1 [-Port 9536]
# 流程: mock 契约服务端（tests/mock-uc-contract.mjs，§11 权益模型 + §12 external 支付流）->
#       扩载扩展 -> 账号页：
#       A. 登录 DEVICE_LIMIT_EXCEEDED（平铺 403）→ 就地口径说明（R1-product P0-2 整改：
#          「该服务器限制每账号设备数」+ 已用 2/2 + 双按钮[在已登录设备退出/升级权益]，
#          指引展开含插件内吊销路径；升级权益打开扩展内订阅页，不再跳服务端 Web 死胡同）
#       B. 注入会话 → 总览看板四权益卡（AI/设备/同步/容量，数值与三色阈值）+ 方案徽标行
#       C. 左侧导航：订阅管理前移第二位 + sessionStorage 状态记忆
#       D. 订阅管理页三卡（当前方案/云端用量/升级与续费）+ 同步权益状态行
#       E. 弹出式订阅页：方案双列 + 月/年切换 + 渠道 + 确认下单 → payKind=external 流
#          （新标签托管页 + 订单轮询 → paid → 支付成功 → onPaid 即时刷新：看板翻 Pro，
#           R1-visual #16 回归；mock 在翻 paid 后同步把 /me/usage 权益切 pro）
#       F. 账号同步 403 SYNC_NOT_IN_PLAN → 状态行语义（不弹错误 toast）
#          （v5.1：设置页账号同步卡迁入用户中心数据与同步分区——同步触发按钮改为「账号双向同步」，
#            原快捷卡「⇅ 账号同步」泛用按钮被迁入的三动作按钮组取代，断言目标不变）
#       G. planErrorFromRes：413 CAPACITY_EXCEEDED 文案含 used/limit 人性化显示 + mxCode
#       H. SSE 单例会话失效回归（R1-code P1-2 整改）：同会话重入复用连接；
#          换令牌（登出→换号）重入 → 旧连接关闭并按新会话重建
#       I. 设备会话真契约 e2e（CONTRACT §3.6/§3.7 令牌治理后）：直连探针 list-sessions
#          形状（无 token 字段 + 服务端标注 current）与 revoke-session {id} 未知 400；
#          UI 流：账号安全→设备与会话渲染两条、当前会话「当前设备」无吊销钮、非当前有
#          吊销钮、配额口径行 X / N 台；点吊销 → 成功 toast + 列表少一条；{token} 兼容形态
#       J. 验证码免密登录旅程（B40，CONTRACT §3.16）：契约探针（发码 type:'sign-in' 200 +
#          email-otp 6 位码换 token / 非 6 位 400 INVALID_OTP）+ UI 流：v3 认证首屏「验证码登录」tab
#          切「验证码登录」→ 密码字段隐藏、验证码字段+发送按钮可见 → 发码 200 + 冷却 →
#          6 位码提交换令牌 → 登录成功进看板；切回「密码登录」密码字段恢复
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = (9530 + (Get-Random -Maximum 60))
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  $nodeDirs = @(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  foreach ($nd in $nodeDirs) { if (Test-Path -LiteralPath (Join-Path $nd.FullName 'node.exe')) { $env:PATH = $nd.FullName + ';' + $env:PATH; break } }
}
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function FromJson {
  # CDP eval 结果解析：必须 ValueFromPipeline——简单函数参数不会从管道绑定（踩坑记录：
  # 无该声明的版本收到的恒为 $null，全部断言空转失败）
  param([Parameter(ValueFromPipeline = $true)] $raw)
  process {
    try { return $raw | ConvertFrom-Json }
    catch { Write-Host ("RAW-NON-JSON: " + ("$raw")); return $null }
  }
}
function Wait-PageReady([int]$P, [string]$UrlMatch, [int]$Tries = 30) {
  # 页面/模块冷启动竞态防护：轮询到 #main 就绪（或超时）再继续断言
  for ($i = 0; $i -lt $Tries; $i++) {
    $r = Invoke-CdpEval $P $UrlMatch "JSON.stringify({ ready: document.readyState, main: !!document.getElementById('main') })" 10
    try { $o = $r | ConvertFrom-Json } catch { Start-Sleep -Milliseconds 500; continue }
    if ($o -and $o.ready -eq 'complete' -and $o.main) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
function Has($o, $prop, $sub) {
  # null 安全包含判断：$o 或属性为 null 时返回 false（eval 超时/解析失败不让脚本崩）
  if ($null -eq $o) { return $false }
  $v = $o.$prop
  if ($null -eq $v) { return $false }
  return ("$v").Contains($sub)
}
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

function Invoke-CdpEval([int]$P, [string]$UrlMatch, [string]$Js, [int]$TimeoutSec = 25) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } | Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { return 'NO_TARGET' }
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ct = [System.Threading.CancellationToken]::None
  $ct2 = [System.Threading.CancellationTokenSource]::new(5000).Token
  try { $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct2).Wait() }
  catch { $ws.Dispose(); return 'CONNECT_TIMEOUT' }   # 导航窗口期连接可能超时：快速失败重试
  $req = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Js; awaitPromise = $true; returnByValue = $true; userGesture = $true } } | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
  $buf = New-Object byte[] 4194304
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $out = $null
  while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
    $ms = New-Object System.IO.MemoryStream
    $task = $null; $endOfMessage = $false
    do {
      # 修复（2026-11-05）：>3s 的 eval（页内 awaitPromise 轮询）会让首次 Wait(3000) 超时——
      # 旧实现在超时切片后重新调用 ReceiveAsync，与仍挂起的旧任务重入 → WebSocket 抛
      # InvalidOperationException（AggregateException）整个脚本崩。现保留同一 task 继续切片等待。
      if (-not $task) { $task = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $ct) }
      if (-not $task.Wait(3000)) { continue }   # 3s 切片超时：继续等同一个 ReceiveAsync（总时长受外层 TimeoutSec 约束）
      if ($task.Result.Count -gt 0) { $ms.Write($buf, 0, $task.Result.Count) }
      $endOfMessage = $task.Result.EndOfMessage
      $task = $null
    } while (-not $endOfMessage)
    $msg = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
    try { $obj = $msg | ConvertFrom-Json } catch { continue }   # 协议帧解析（此处必须直解析，FromJson 会打印噪声并破坏循环语义）
    if ($obj.id -eq 1) { $out = $obj; break }
  }
  $ws.Dispose()
  if (-not $out) { return 'EVAL_TIMEOUT' }
  if ($out.error) { return 'CDP_ERR: ' + $out.error.message }   # 上下文销毁等协议级错误（此前被吞成 null）
  if ($out.result.exceptionDetails) { return 'PAGE_ERR: ' + $out.result.exceptionDetails.exception.description }
  return $out.result.result.value
}

# ---- mock 契约服务端（node tests/mock-uc-contract.mjs） ----
# 清扫上一轮残留的调试实例（headless Edge / mock node），防端口与资源挤兑
Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*--load-extension=*' -and $_.CommandLine -like '*--remote-debugging-port=*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*mock-uc-contract.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 800

$mockPort = 9700 + (Get-Random -Maximum 100)
$mock = Start-Process -FilePath 'node' -ArgumentList (Join-Path $PSScriptRoot 'mock-uc-contract.mjs'), "$mockPort" -PassThru -WindowStyle Hidden
$base = "http://127.0.0.1:$mockPort"
$mockUp = $false
for ($i = 0; $i -lt 20; $i++) { try { $h = Invoke-RestMethod -Uri "$base/api/v2/health" -TimeoutSec 2; if ($h.status -eq 'ok') { $mockUp = $true; break } } catch { Start-Sleep -Milliseconds 300 } }
Check 'mock contract server up' $mockUp $mockPort

$prof = Join-Path $env:TEMP ("moox-b39-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$ExtensionDir", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
$extId = $null
try {
  for ($i = 0; $i -lt 80; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      $sw = $list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' } | Select-Object -First 1
      if ($sw) { $extId = ($sw.url -split '/')[2]; break }
    } catch {}
  }
  Check 'extension loaded' ($null -ne $extId) $extId
  $extBase = "chrome-extension://$extId"

  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$extBase/moox.html%23/account" | Out-Null
  Start-Sleep -Seconds 3
  Wait-PageReady $Port 'account' | Out-Null
  $setjs = @"
(async () => {
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { accountServer: '$base' });
  await chrome.storage.local.set({ settings: next });
  return 'settings-ok';
})()
"@
  $r = Invoke-CdpEval $Port 'account' $setjs
  Check 'settings: accountServer -> mock' ($r -eq 'settings-ok') $r

  # ---- A. 登录 DEVICE_LIMIT_EXCEEDED → 就地口径说明 + 双按钮（§11.2 执行点 2 / R1-product P0-2） ----
  # 注：按钮文案与断言随 R1 整改更新——原「前往服务端升级」（指向无购买/无设备管理的 Web 死胡同）
  # 改为「在已登录设备退出」+「升级权益」（扩展内订阅页）
  $devjs = @"
(async () => {
  const m = await import('$extBase/js/auth.js');
  try {
    await m.login({ email: 'limit@test.dev', password: 'secret123' });
    return 'NO_THROW';
  } catch (e) {
    return JSON.stringify({ mx: e.mxCode || '', msg: (e.message || '').slice(0, 80) });
  }
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $devjs) | FromJson
  Check 'auth.login surfaces mxCode DEVICE_LIMIT_EXCEEDED' ($r.mx -eq 'DEVICE_LIMIT_EXCEEDED') ($r | ConvertTo-Json -Compress)
  # UI 路径：切「账号密码」tab → 勾选协议（v3 硬门槛）→ 填表提交 → tryCall + paintDeviceLimit 就地红字
  $loginjs = @"
(async () => {
  const pwdTab = document.querySelector('.kt-tab[data-tab="pwd"]');
  if (!pwdTab) return 'NO_TAB';
  pwdTab.click();
  await new Promise(r => setTimeout(r, 200));
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return 'NO_PANEL';
  const agree = panel.querySelector('.mx-agree input[type=checkbox]');
  if (!agree) return 'NO_AGREE';
  if (!agree.checked) agree.click();
  await new Promise(r => setTimeout(r, 200));
  const email = panel.querySelector('input[type=email]');
  const pwd = panel.querySelector('input[type=password]');
  const btn = Array.from(panel.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '登录' || (b.textContent || '').trim() === 'Sign in');
  if (!email || !pwd || !btn) return 'NO_FIELD';
  email.value = 'limit@test.dev';
  pwd.value = 'secret123';
  btn.click();
  await new Promise(r => setTimeout(r, 2000));
  const txt = document.getElementById('main').innerText || '';
  const btns = Array.from(document.querySelectorAll('#main button')).map(b => (b.textContent || '').trim());
  return JSON.stringify({
    redText: txt.includes('该服务器限制每账号设备数') || txt.toLowerCase().includes('limits devices per account'),
    count2: txt.includes('当前方案 2 台') || txt.includes('2 / 2'),
    upBtn: btns.some(b => b.includes('升级权益') || b.toLowerCase().includes('upgrade plan')),
    revokeBtn: btns.some(b => b.includes('在已登录设备退出') || b.toLowerCase().includes('sign out on a signed-in device'))
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $loginjs) | FromJson
  Check 'login device-limit: wording + used/limit + two in-place buttons' ($r.redText -and $r.count2 -and $r.upBtn -and $r.revokeBtn) ($r | ConvertTo-Json -Compress)
  # ①「在已登录设备退出」→ 指引展开（含插件内路径：账号安全 → 设备与会话 → 吊销）
  $guidejs = @"
(async () => {
  const btn = Array.from(document.querySelectorAll('#main button')).find(b => (b.textContent || '').includes('在已登录设备退出') || (b.textContent || '').toLowerCase().includes('sign out on a signed-in device'));
  if (!btn) return 'NO_BTN';
  btn.click();
  await new Promise(r => setTimeout(r, 300));
  const txt = document.getElementById('main').innerText || '';
  return JSON.stringify({ guide: (txt.includes('设备与会话') && txt.includes('吊销')) || (txt.toLowerCase().includes('devices & sessions') && txt.toLowerCase().includes('revoke')) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $guidejs) | FromJson
  Check 'device-limit guide expands with in-extension revoke path' ($r.guide) ($r | ConvertTo-Json -Compress)
  # ②「升级权益」→ 扩展内弹出式订阅页（不跳服务端）；未登录确认下单 → pay.needLogin 提示，不假下单
  $upjs = @"
(async () => {
  const btn = Array.from(document.querySelectorAll('#main button')).find(b => (b.textContent || '').includes('升级权益') || (b.textContent || '').toLowerCase().includes('upgrade plan'));
  if (!btn) return 'NO_BTN';
  btn.click();
  await new Promise(r => setTimeout(r, 800));
  const modal = document.querySelector('.uc-submodal');
  if (!modal) return JSON.stringify({ open: false });
  const confirm = Array.from(modal.querySelectorAll('button')).find(b => (b.textContent || '').includes('确认下单') || (b.textContent || '').toLowerCase().includes('place order'));
  let needLogin = false;
  if (confirm) {
    confirm.click();
    await new Promise(r => setTimeout(r, 400));
    const toastEl = document.querySelector('.kt-toast');
    needLogin = !!toastEl && ((toastEl.textContent || '').includes('需要先登录') || (toastEl.textContent || '').toLowerCase().includes('require sign-in'));
  }
  const plans = modal.querySelectorAll('.uc-plan').length;
  const x = modal.querySelector('.pay-head .kt-btn');
  if (x) x.click();
  return JSON.stringify({ open: true, plans, needLogin });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $upjs) | FromJson
  Check 'device-limit upgrade: in-extension dialog + need-login guard (no server jump)' ($r.open -and $r.plans -ge 1 -and $r.needLogin) ($r | ConvertTo-Json -Compress)

  # ---- B. 注入会话（明文 token，decryptSecret 对非信封原样通过） → 总览看板四权益卡 ----
  $sessjs = @"
(async () => {
  await chrome.storage.local.set({ kt_session: { email: 'mock@test.dev', token: 'mock-tok-1', loginAt: Date.now(), mode: 'remote' } });
  location.reload();
  return 'reloading';
})()
"@
  Invoke-CdpEval $Port 'account' $sessjs | Out-Null
  Start-Sleep -Seconds 3
  $dash = Invoke-CdpEval $Port 'account' "(() => {
    const cards = Array.from(document.querySelectorAll('.uc-ent'));
    const txt = document.getElementById('main').textContent || '';
    return JSON.stringify({
      n: cards.length,
      ai: cards[0] ? cards[0].textContent : '',
      dev: cards[1] ? cards[1].textContent : '',
      sync: cards[2] ? cards[2].textContent : '',
      cap: cards[3] ? cards[3].textContent : '',
      planRow: !!document.querySelector('.uc-planrow'),
      planBadgeFree: txt.includes('Free'),
      active: txt.includes('生效中') || txt.toLowerCase().includes('active')
    });
  })()" | FromJson
  Check 'overview dashboard renders 4 entitlement cards' ($dash.n -eq 4) "n=$($dash.n)"
  Check 'AI card 12/30 used today' (Has $dash 'ai' '12 / 30') $dash.ai
  Check 'devices card 1/2' (Has $dash 'dev' '1 / 2') $dash.dev
  Check 'sync card not-in-plan + upgrade btn' ((Has $dash 'sync' '未开通') -and (Has $dash 'sync' '去升级')) $dash.sync
  Check 'capacity card humanized 2.50 MB' (Has $dash 'cap' '2.50 MB') $dash.cap
  Check 'plan row: Free badge + active status' ($dash.planRow -and $dash.planBadgeFree -and $dash.active) ($dash | ConvertTo-Json -Compress)
  # 三色阈值：AI 12/30 = 40% → accent（无橙/红内联色）；容量 25% → accent
  $thr = Invoke-CdpEval $Port 'account' "(() => {
    const bars = Array.from(document.querySelectorAll('.uc-ent .uc-bar > div'));
    return JSON.stringify({ colors: bars.map(b => b.style.background || ''), widths: bars.map(b => b.style.width || '') });
  })()" | FromJson
  Check 'progress bars accent under 80pct' ($thr.colors.Count -ge 3 -and -not ($thr.colors -contains '#f5a623') -and -not ($thr.colors -contains '#d93025')) ($thr | ConvertTo-Json -Compress)

  # ---- C. 左侧导航：订阅管理前移第二位 + sessionStorage 记忆 ----
  $nav = Invoke-CdpEval $Port 'account' "(() => {
    const btns = Array.from(document.querySelectorAll('.uc-navbtn'));
    btns[1].click();
    return JSON.stringify({ n: btns.length, second: btns[1].dataset.sec, mem: sessionStorage.getItem('mxUcSec'),
      labels: btns.map(b => b.textContent) });
  })()" | FromJson
  Check 'nav: 5 sections, billing moved to #2, state remembered' ($nav.n -eq 5 -and $nav.second -eq 'billing' -and $nav.mem -eq 'billing') ($nav | ConvertTo-Json -Compress)
  $navLab = $nav.labels -join '|'
  Check 'nav label renamed to 订阅管理/Subscription' ((Has @{p=$navLab} 'p' '订阅管理') -or (Has @{p=$navLab} 'p' 'subscription')) $navLab

  # ---- D. 订阅管理页三卡 + 同步权益状态行 ----
  $bill = Invoke-CdpEval $Port 'account' "(() => {
    const sec = document.getElementById('uc-billing');
    const line = document.getElementById('acct-syncplan');
    return JSON.stringify({
      txt: sec ? sec.textContent : '',
      curPlan: sec ? sec.textContent.includes('当前方案') || sec.textContent.includes('Current plan') : false,
      usage: sec ? (sec.textContent.includes('云端用量') || sec.textContent.toLowerCase().includes('cloud usage')) : false,
      entList: sec ? sec.textContent.includes('权益清单') || sec.textContent.toLowerCase().includes('entitlements') : false,
      upBtn: !!Array.from(sec ? sec.querySelectorAll('button') : []).find(b => (b.textContent || '').includes('升级 Pro') || (b.textContent || '').toLowerCase().includes('upgrade to pro')),
      syncLine: line ? (line.style.display !== 'none' && (line.textContent.includes('云同步') || line.textContent.toLowerCase().includes('cloud sync'))) : false,
      upgradeLink: line ? !!line.querySelector('a') : false
    });
  })()" | FromJson
  Check 'billing: current-plan + usage detail + entitlement list' ($bill.curPlan -and $bill.usage -and $bill.entList) ($bill | ConvertTo-Json -Compress)
  Check 'billing: upgrade CTA present' ($bill.upBtn) ($bill | ConvertTo-Json -Compress)
  Check 'data section: sync plan blocked line + go-upgrade link' ($bill.syncLine -and $bill.upgradeLink) ($bill | ConvertTo-Json -Compress)

  # ---- E. 弹出式订阅页：双列方案 + 月/年切换 + 渠道 + 确认下单 → external 流 ----
  Invoke-CdpEval $Port 'account' "(() => { const b = Array.from(document.querySelectorAll('#uc-billing button')).find(x => (x.textContent || '').includes('升级 Pro')); if (b) b.click(); return 'clicked'; })()" | Out-Null
  Start-Sleep -Milliseconds 800
  $dlg = Invoke-CdpEval $Port 'account' "(() => {
    const modal = document.querySelector('.uc-submodal');
    if (!modal) return JSON.stringify({ open: false });
    return JSON.stringify({ open: true, plans: modal.querySelectorAll('.uc-plan').length,
      picked: modal.querySelectorAll('.uc-plan.picked').length,
      month: modal.textContent.includes('月付') || modal.textContent.toLowerCase().includes('monthly'),
      year: modal.textContent.includes('年付') || modal.textContent.toLowerCase().includes('yearly'),
      proEnt: modal.textContent.includes('300') });
  })()" | FromJson
  Check 'subscription dialog opens with 2 plan cards' ($dlg.open -and $dlg.plans -eq 2) ($dlg | ConvertTo-Json -Compress)
  Check 'dialog: period toggle + pro entitlement value' ($dlg.month -and $dlg.year -and $dlg.proEnt) ($dlg | ConvertTo-Json -Compress)
  # 切年付 → Pro 卡价格变 ¥99；确认下单 → external 支付流
  Invoke-CdpEval $Port 'account' "(() => { const seg = document.querySelector('.uc-submodal .mx-seg button:nth-child(2)'); if (seg) seg.click(); return 'year'; })()" | Out-Null
  Start-Sleep -Milliseconds 300
  $yr = Invoke-CdpEval $Port 'account' "(() => { const m = document.querySelector('.uc-submodal'); return m ? m.textContent.includes('99') : false; })()"
  Check 'yearly price toggle shows ¥99' $yr "year=$yr"
  Invoke-CdpEval $Port 'account' "(() => { const m = document.querySelector('.uc-submodal'); const b = Array.from(m.querySelectorAll('button')).find(x => (x.textContent || '').includes('确认下单') || (x.textContent || '').toLowerCase().includes('place order')); if (!b) return 'NO_CONFIRM'; b.click(); return 'ordered'; })()" | Out-Null
  Start-Sleep -Seconds 2
  $pay = Invoke-CdpEval $Port 'account' "(() => {
    const overlay = document.querySelector('.pay-overlay');
    if (!overlay) return JSON.stringify({ open: false });
    const txt = overlay.textContent || '';
    const btns = Array.from(overlay.querySelectorAll('button')).map(b => b.textContent || '');
    return JSON.stringify({ open: true, external: txt.includes('支付页') || txt.toLowerCase().includes('payment page'),
      copy: btns.some(b => b.includes('复制支付链接') || b.toLowerCase().includes('copy payment link')),
      check: btns.some(b => b.includes('我已完成支付') || b.toLowerCase().includes('paid')),
      noSandbox: !txt.includes('沙箱支付令牌') });
  })()" | FromJson
  Check 'external pay dialog: open + copy fallback + no sandboxToken' ($pay.open -and $pay.copy -and $pay.check -and $pay.noSandbox) ($pay | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 2
  $tabOpened = $false
  try { $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"; $tabOpened = !!($targets | Where-Object { $_.url -like '*pay.mock.example*' }) } catch {}
  Check 'external: hosted pay page opened in new tab' $tabOpened 'pay.mock.example target'
  # mock 4s 后翻 paid、客户端 3s 轮询 → 这里轮询等待（固定等 6s 会卡在边界上）
  $paid = ''
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    $paid = Invoke-CdpEval $Port 'account' "(() => {
      const st = document.querySelector('.pay-overlay .pay-status');
      return st ? st.textContent : (document.querySelector('.pay-overlay') ? 'NO_STATUS' : 'OVERLAY_GONE');
    })()"
    if ((Has @{p=$paid} 'p' '支付成功') -or (Has @{p=$paid} 'p' 'paid — pro')) { break }
  }
  Check 'external: order polled to paid -> success feedback' ((Has @{p=$paid} 'p' '支付成功') -or (Has @{p=$paid} 'p' 'paid — pro')) $paid
  # R1-visual #16 回归：onPaid 即时刷新——成功弹层未关时，背景看板方案行应已翻 Pro
  # （mock 在订单翻 paid 后同步把 /me/usage 权益切 pro；旧实况「弹层说已生效、背景仍 Free」）
  $planrow = ''
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $planrow = Invoke-CdpEval $Port 'account' "(() => { const row = document.querySelector('.uc-planrow'); return row ? (row.textContent || '') : 'NO_ROW'; })()"
    if ((Has @{p=$planrow} 'p' 'Pro') -and -not (Has @{p=$planrow} 'p' '免费版')) { break }
  }
  Check 'after paid: dashboard plan row flips to Pro without closing dialog' ((Has @{p=$planrow} 'p' 'Pro') -and -not (Has @{p=$planrow} 'p' '免费版')) $planrow

  # ---- F. 账号同步 403 SYNC_NOT_IN_PLAN → 状态行语义，不弹错误 toast（§11.2 执行点 3） ----
  # 分步 eval（导航点击 / 同步点击 / 状态读取分三次，避免单次长 awaitPromise 偶发超时）
  # 2026-11-09（用户指令）：云服务（账号同步/自动同步/云端版本）自设置页数据管理迁入用户中心
  # 数据与同步区，原位置仅留跳转提示。断言回到用户中心实测：数据分区 → 账号同步 →
  # #acct-syncplan 状态行亮起、无错误 toast（§11.2 执行点 3 语义不变）
  Invoke-CdpEval $Port 'account' "(() => { document.querySelector('.pay-overlay') && document.querySelector('.pay-overlay').remove(); return 'cleaned'; })()" | Out-Null
  Invoke-CdpEval $Port 'account' "(() => { const b = Array.from(document.querySelectorAll('.uc-navbtn')).find(x => x.dataset.sec === 'data'); if (!b) return 'NO_NAV'; b.click(); return 'nav-data'; })()" | Out-Null
  Start-Sleep -Milliseconds 800
  Invoke-CdpEval $Port 'account' "(() => { const b = Array.from(document.querySelectorAll('#uc-data button')).find(x => (x.textContent || '').includes('账号同步')); if (!b) return 'NO_SYNC_BTN'; b.click(); return 'sync-clicked'; })()" | Out-Null
  Start-Sleep -Seconds 3
  $syncbr = Invoke-CdpEval $Port 'account' "(() => {
    const line = document.getElementById('acct-syncplan');
    const errToast = document.querySelector('.kt-toast.kt-error');
    return JSON.stringify({ lineShown: !!line && line.style.display !== 'none',
      lineTxt: line ? line.textContent.slice(0, 60) : '', errToast: !!errToast });
  })()" | FromJson
  Check 'sync 403 SYNC_NOT_IN_PLAN: status line, no error toast' ($syncbr.lineShown -and -not $syncbr.errToast) ($syncbr | ConvertTo-Json -Compress)

  # ---- G. planErrorFromRes：413 CAPACITY_EXCEEDED 文案含 used/limit 人性化显示（§11.2 执行点 4） ----
  $cap = Invoke-CdpEval $Port 'account' "((async () => {
    const m = await import('$extBase/js/common.js');
    const err = m.planErrorFromRes({ ok: false, status: 413, json: { error: { code: 'CAPACITY_EXCEEDED' }, used: 3072, limit: 2048 } });
    const notPlan = m.planErrorFromRes({ ok: false, status: 403, json: { error: { code: 'SYNC_NOT_IN_PLAN' } } });
    const pass = m.planErrorFromRes({ ok: false, status: 500, json: { error: { code: 'OTHER' } } });
    return JSON.stringify({ msg: err ? err.message : '', mx: err ? err.mxCode : '', syncMx: notPlan ? notPlan.mxCode : '', passNull: pass === null });
  })())" | FromJson
  Check '413 capacity message humanized (3.0 KB / 2.0 KB) + mxCode' ((Has $cap 'msg' '3.0 KB') -and (Has $cap 'msg' '2.0 KB') -and (Has $cap 'mx' 'CAPACITY_EXCEEDED')) ($cap | ConvertTo-Json -Compress)
  Check '403 SYNC_NOT_IN_PLAN mxCode + non-entitlement null' ($cap.syncMx -eq 'SYNC_NOT_IN_PLAN' -and $cap.passNull) ($cap | ConvertTo-Json -Compress)

  # ---- H. SSE 单例会话失效回归（R1-code P1-2 整改） ----
  # 同一会话重入 → 复用同一连接对象；换令牌（登出→换号/轮换）后重入 → 旧连接关闭、按新会话重建。
  # 临时把 accountAutoSync 置 on 驱动 watchRemoteSync 建连，测毕还原现场（开关 off → 连接关闭）。
  # mock 无 /api/v2/events：建连 fetch 得 404 进退避循环，不影响「连接对象生命周期」断言。
  $ssejs = @"
(async () => {
  const m = await import('$extBase/js/common.js');
  const got = await chrome.storage.local.get('settings');
  const prev = got.settings || {};
  await chrome.storage.local.set({ settings: Object.assign({}, prev, { accountAutoSync: 'on' }) });
  const c1 = await m.watchRemoteSync();
  const c2 = await m.watchRemoteSync();
  const same = !!(c1 && c2 && c1 === c2);            // 同会话重入：单例复用
  await chrome.storage.local.set({ kt_session: { email: 'mock@test.dev', token: 'mock-tok-2', loginAt: Date.now(), mode: 'remote' } });
  const c3 = await m.watchRemoteSync();
  const rebuilt = !!(c3 && c1 && c3 !== c1);         // 换令牌：旧连接关闭并按新会话重建
  const c4 = await m.watchRemoteSync();
  const stable = !!(c4 && c3 === c4);                // 新会话重入：继续复用
  await chrome.storage.local.set({ kt_session: { email: 'mock@test.dev', token: 'mock-tok-1', loginAt: Date.now(), mode: 'remote' } });
  await chrome.storage.local.set({ settings: prev }); // 还原现场（开关 off → 下一次重入关闭连接）
  await m.watchRemoteSync();
  return JSON.stringify({ same, rebuilt, stable });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $ssejs) | FromJson
  Check 'sse singleton reuses connection for the same session' ($r.same -and $r.stable) ($r | ConvertTo-Json -Compress)
  Check 'sse singleton closes old connection and rebuilds on session change' ($r.rebuilt) ($r | ConvertTo-Json -Compress)

  # ---- I. 设备会话真契约 e2e（CONTRACT §3.6/§3.7，令牌治理 R1-product P1-2 后） ----
  # 直连探针（页面 fetch → mock，带 Bearer mock-tok-1）先验契约形状，再走 UI 流断言。
  # ① list-sessions：200 + 两条 + 服务端标注 current（恒一条 true）；列表项**无 token 字段**
  $lsjs = @"
(async () => {
  const r = await fetch('$base/api/v2/auth/list-sessions', { headers: { authorization: 'Bearer mock-tok-1' } });
  const list = await r.json();
  const n = Array.isArray(list) ? list.length : -1;
  const cur = Array.isArray(list) ? list.filter((s) => s.current === true).length : 0;
  const noToken = n > 0 && list.every((s) => s && !('token' in s));
  const keysOk = n > 0 && list.every((s) => s && typeof s.id === 'string' && typeof s.ipAddress === 'string'
    && typeof s.userAgent === 'string' && !!s.createdAt && !!s.updatedAt && !!s.expiresAt
    && typeof s.userId === 'string' && typeof s.current === 'boolean');
  return JSON.stringify({ status: r.status, n, curOne: cur === 1, noToken, keysOk });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $lsjs) | FromJson
  Check 'contract: list-sessions 200, 2 sessions, exactly one server-annotated current' ($r.status -eq 200 -and $r.n -eq 2 -and $r.curOne) ($r | ConvertTo-Json -Compress)
  Check 'contract: list-sessions items carry NO token field + full §3.6 key set' ($r.noToken -and $r.keysOk) ($r | ConvertTo-Json -Compress)
  # ② revoke-session {id}：未知 id → better-auth 原生 400 VALIDATION_ERROR（不泄露存在性，§3.7）
  $rvjs = @"
(async () => {
  const r = await fetch('$base/api/v2/auth/revoke-session', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer mock-tok-1' },
    body: JSON.stringify({ id: 'sess-unknown' })
  });
  const j = await r.json();
  return JSON.stringify({ status: r.status, code: (j && j.code) || '' });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $rvjs) | FromJson
  Check 'contract: revoke-session unknown id -> 400 VALIDATION_ERROR (no existence leak)' ($r.status -eq 400 -and $r.code -eq 'VALIDATION_ERROR') ($r | ConvertTo-Json -Compress)
  # ③ UI 流：账号安全 → 设备与会话卡：两条会话；当前会话「当前设备」徽标且无吊销钮；
  #    非当前会话有吊销钮；配额口径行「已用 X / N 台」可见（P1-3 口径）
  Invoke-CdpEval $Port 'account' "(() => { const b = Array.from(document.querySelectorAll('.uc-navbtn')).find(x => x.dataset.sec === 'security'); if (!b) return 'NO_NAV'; b.click(); return 'nav-security'; })()" | Out-Null
  Start-Sleep -Milliseconds 500
  $sessui = Invoke-CdpEval $Port 'account' "(() => {
    const card = Array.from(document.querySelectorAll('.kt-card')).find((c) => {
      const h = c.querySelector('h3');
      return h && ((h.textContent || '').includes('设备与会话') || (h.textContent || '').toLowerCase().includes('devices'));
    });
    if (!card) return 'NO_CARD';
    const rows = Array.from(card.querySelectorAll('.kt-row'));
    const curRow = rows.find((rw) => (rw.textContent || '').includes('当前设备') || (rw.textContent || '').toLowerCase().includes('this device'));
    const otherRows = rows.filter((rw) => rw !== curRow);
    const btnsOf = (rw) => rw ? Array.from(rw.querySelectorAll('button')).map((b) => (b.textContent || '').trim()) : [];
    const quota = card.querySelector('p.kt-hint');
    const quotaShown = !!quota && quota.style.display !== 'none';
    return JSON.stringify({
      rows: rows.length,
      curBadge: !!curRow,
      curNoRevoke: !!curRow && btnsOf(curRow).every((b) => !(b.includes('吊销') || b.toLowerCase().includes('revoke'))),
      otherHasRevoke: otherRows.length > 0 && otherRows.every((rw) => btnsOf(rw).some((b) => b.includes('吊销') || b.toLowerCase().includes('revoke'))),
      quotaShown,
      quota: quota ? (quota.textContent || '') : ''
    });
  })()" | FromJson
  Check 'security: device & sessions card renders 2 session rows' ($sessui.rows -eq 2) "rows=$($sessui.rows) :: $($sessui | ConvertTo-Json -Compress)"
  Check 'current session row: 当前设备 badge and NO revoke button' ($sessui.curBadge -and $sessui.curNoRevoke) ($sessui | ConvertTo-Json -Compress)
  Check 'non-current session row: revoke button present' ($sessui.otherHasRevoke) ($sessui | ConvertTo-Json -Compress)
  Check 'quota line: X / N 台 device slots shown' ($sessui.quotaShown -and ("$($sessui.quota)" -match '\d+\s*/\s*\d+\s*台' -or "$($sessui.quota)" -match '\d+ of \d+ in use')) "$($sessui.quota)"
  # ④ 点吊销（非当前会话）→ 请求体 {id}（§3.7 新口径）→ 成功 toast + 列表少一条 + 口径行已用数同步减一
  $rvClick = Invoke-CdpEval $Port 'account' "(() => { const card = Array.from(document.querySelectorAll('.kt-card')).find((c) => { const h = c.querySelector('h3'); return h && ((h.textContent || '').includes('设备与会话') || (h.textContent || '').toLowerCase().includes('devices')); }); if (!card) return 'NO_CARD'; const rows = Array.from(card.querySelectorAll('.kt-row')); const target = rows.find((rw) => Array.from(rw.querySelectorAll('button')).some((b) => (b.textContent || '').includes('吊销') || (b.textContent || '').toLowerCase().includes('revoke'))); if (!target) return 'NO_TARGET'; const btn = Array.from(target.querySelectorAll('button')).find((b) => (b.textContent || '').includes('吊销') || (b.textContent || '').toLowerCase().includes('revoke')); btn.click(); return 'clicked'; })()"
  $rvRead = "(() => { const card = Array.from(document.querySelectorAll('.kt-card')).find((c) => { const h = c.querySelector('h3'); return h && ((h.textContent || '').includes('设备与会话') || (h.textContent || '').toLowerCase().includes('devices')); }); if (!card) return JSON.stringify({ open: false }); const rows2 = Array.from(card.querySelectorAll('.kt-row')); const toastEl = document.querySelector('.kt-toast'); const quota = card.querySelector('p.kt-hint'); return JSON.stringify({ toastOk: !!toastEl && toastEl.classList.contains('kt-ok'), toast: toastEl ? (toastEl.textContent || '') : '', rows: rows2.length, curLeft: rows2.length === 1 && ((rows2[0].textContent || '').includes('当前设备') || (rows2[0].textContent || '').toLowerCase().includes('this device')), quota: quota && quota.style.display !== 'none' ? (quota.textContent || '') : '' }); })()"
  $r = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $tmp = (Invoke-CdpEval $Port 'account' $rvRead 15) | FromJson
    if ($null -ne $tmp -and $tmp.rows -eq 1) { $r = $tmp; break }
    if ($null -eq $r) { $r = $tmp }
  }
  Check 'revoke click: success toast 会话已吊销 (kt-ok)' ($rvClick -eq 'clicked' -and $null -ne $r -and $r.toastOk -and ((Has $r 'toast' '会话已吊销') -or (Has $r 'toast' 'revoked'))) ($r | ConvertTo-Json -Compress)
  Check 'revoke click: list shrinks to 1, current session remains' ($null -ne $r -and $r.rows -eq 1 -and $r.curLeft) ($r | ConvertTo-Json -Compress)
  Check 'quota line: used count drops to 1 after revoke' ($null -ne $r -and ("$($r.quota)" -match '已用 1\s*/' -or "$($r.quota)" -match '\b1 of \d+ in use')) "$($r.quota)"
  # ⑤ {token} 兼容形态（§3.7 双参桥接另一半）：直接探针吊销当前会话 → 200 {status:true} + 列表清空
  #    （UI 流已断言 {id} 口径；此处单独验证原生 {token} 形态同样被 mock 桥接处理）
  $tokjs = @"
(async () => {
  const r1 = await fetch('$base/api/v2/auth/revoke-session', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer mock-tok-1' },
    body: JSON.stringify({ token: 'mock-tok-1' })
  });
  const j1 = await r1.json();
  const r2 = await fetch('$base/api/v2/auth/list-sessions', { headers: { authorization: 'Bearer mock-tok-1' } });
  const list = await r2.json();
  return JSON.stringify({ status: r1.status, st: (j1 && j1.status) === true, n: Array.isArray(list) ? list.length : -1 });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $tokjs) | FromJson
  Check 'contract: revoke-session {token} compat form -> 200 {status:true} + list shrinks' ($r.status -eq 200 -and $r.st -and $r.n -eq 0) ($r | ConvertTo-Json -Compress)

  # ---- J. 验证码免密登录旅程（B40，CONTRACT §3.16 emailOTP signInEmailOTP；双 tab 无 e2e 补齐） ----
  # 直连探针先验 mock 契约（沿用 §I 风格），再走 UI 流：登录首屏「密码/验证码」双方式 tab。
  # ① 契约探针：发码端点接受 type:'sign-in'（注册流默认 type 同样 200；枚举安全恒 {success:true}）
  $otpSendjs = @"
(async () => {
  const post = (payload) => fetch('$base/api/v2/auth/email-otp/send-verification-otp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const r1 = await post({ email: 'otp@test.dev', type: 'sign-in' });
  const j1 = await r1.json();
  const r2 = await post({ email: 'otp@test.dev' });   // 注册流默认 type（email-verification）
  const j2 = await r2.json();
  return JSON.stringify({ st1: r1.status, ok1: !!(j1 && j1.success === true), st2: r2.status, ok2: !!(j2 && j2.success === true) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $otpSendjs) | FromJson
  Check 'otp mock: send-verification-otp accepts type sign-in + default -> 200 success' ($r.st1 -eq 200 -and $r.ok1 -and $r.st2 -eq 200 -and $r.ok2) ($r | ConvertTo-Json -Compress)
  # ② 契约探针：6 位 otp → 200 token+user（与 §3.4 sign-in/email 同形状）；非 6 位/缺参 → 400 INVALID_OTP
  $otpInjs = @"
(async () => {
  const post = (payload) => fetch('$base/api/v2/auth/sign-in/email-otp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const ok = await post({ email: 'otp@test.dev', otp: '654321' });
  const okJ = await ok.json();
  const bad = await post({ email: 'otp@test.dev', otp: '12345' });
  const badJ = await bad.json();
  const miss = await post({});
  return JSON.stringify({
    stOk: ok.status, token: !!(okJ && okJ.token), hasUser: !!(okJ && okJ.user && okJ.user.id && okJ.user.email),
    stBad: bad.status, badCode: (badJ && badJ.code) || '', badMsg: (badJ && badJ.message) || '', stMiss: miss.status
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $otpInjs) | FromJson
  Check 'otp mock: sign-in/email-otp 6-digit -> 200 token+user (same shape as sign-in/email)' ($r.stOk -eq 200 -and $r.token -and $r.hasUser) ($r | ConvertTo-Json -Compress)
  Check 'otp mock: sign-in/email-otp bad/missing otp -> 400 INVALID_OTP' ($r.stBad -eq 400 -and $r.badCode -eq 'INVALID_OTP' -and (Has $r 'badMsg' 'Invalid OTP') -and $r.stMiss -eq 400) ($r | ConvertTo-Json -Compress)
  # ③ UI：清会话回到登录首屏 → 点「验证码登录」tab（v3 双 tab：otp 默认/pwd）→ 可见面板含
  #    邮箱+验证码字段+发送按钮+协议勾选，且不含密码字段（定位走结构，双语无关）
  Invoke-CdpEval $Port 'account' "(() => { chrome.storage.local.remove('kt_session'); location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  Wait-PageReady $Port 'account' | Out-Null
  $otpTabjs = @"
(async () => {
  const otpTab = document.querySelector('.kt-tab[data-tab="otp"]');
  const pwdTab = document.querySelector('.kt-tab[data-tab="pwd"]');
  if (!otpTab || !pwdTab) return 'NO_TAB';
  otpTab.click();
  await new Promise((r) => setTimeout(r, 300));
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return 'NO_PANEL';
  const pwdInput = panel.querySelector('input[type=password]');
  const otpInput = Array.from(panel.querySelectorAll('input')).find((i) => { const p = i.placeholder || ''; return p.indexOf('6 位数字验证码') >= 0 || p.indexOf('6-digit code') >= 0; });
  const otpWrap = otpInput ? otpInput.closest('.kt-field') : null;
  const sendBtn = otpWrap ? otpWrap.querySelector('button') : null;
  const agree = panel.querySelector('.mx-agree input[type=checkbox]');
  return JSON.stringify({
    pwdAbsent: !pwdInput,
    otpShown: !!otpWrap && !otpWrap.classList.contains('hidden'),
    otpHasInput: !!otpInput,
    sendBtnThere: !!sendBtn,
    agreeThere: !!agree
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $otpTabjs) | FromJson
  Check 'otp tab: no password field, code field + send button + agreement visible' ($r.pwdAbsent -and $r.otpShown -and $r.otpHasInput -and $r.sendBtnThere -and $r.agreeThere) ($r | ConvertTo-Json -Compress)
  # ④ UI：填邮箱 → 点发送 → mock 200 {success:true} → 成功提示 + 60s 冷却倒计时（按钮禁用）
  $otpClick = Invoke-CdpEval $Port 'account' "(() => { const panel = document.querySelector('.kt-panel:not(.hidden)'); if (!panel) return 'NO_PANEL'; const email = panel.querySelector('input[type=email]'); const otpInput = Array.from(panel.querySelectorAll('input')).find(i => { const ph = i.placeholder || ''; return ph.indexOf('6 位数字验证码') >= 0 || ph.indexOf('6-digit code') >= 0; }); const sendBtn = otpInput ? otpInput.closest('.kt-field').querySelector('button') : null; if (!email || !sendBtn) return 'NO_FIELD'; email.value = 'otp@test.dev'; email.dispatchEvent(new Event('input', { bubbles: true })); sendBtn.click(); return 'clicked'; })()"
  $otpRead = "(() => { const ok = document.querySelector('.kt-msg.ok'); const panel = document.querySelector('.kt-panel:not(.hidden)') || document; const liveBtn = Array.from(panel.querySelectorAll('button')).find(b => /重发|Resend/.test(b.textContent || '') && /\d+s/.test(b.textContent || '')); const cdText = liveBtn ? true : false; return JSON.stringify({ okMsg: !!(ok && ((ok.textContent || '').indexOf('验证码已发送') >= 0 || (ok.textContent || '').toLowerCase().indexOf('code sent') >= 0)), cooldown: !!(cdText && liveBtn.disabled) }); })()"
  $r = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $tmp = (Invoke-CdpEval $Port 'account' $otpRead 15) | FromJson
    if ($null -ne $tmp) { $r = $tmp }
    if ($null -ne $r -and $r.okMsg -and $r.cooldown) { break }
  }
  Check 'otp send: mock 200 -> sent notice + 60s resend cooldown engaged' ($otpClick -eq 'clicked' -and $r.okMsg -and $r.cooldown) ($r | ConvertTo-Json -Compress)
  # ⑤ UI：勾选协议 → 填 6 位码 → 提交 → auth.signInOtp → sign-in/email-otp 200 → 登录成功进看板
  #    （协议勾选为 v3 硬门槛：未勾选时主按钮被拦截；已登录态标志：.uc-ent 四权益卡 + .uc-planrow）
  $otpSignjs = @"
(async () => {
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return 'NO_PANEL';
  const agree = panel.querySelector('.mx-agree input[type=checkbox]');
  if (!agree) return 'NO_AGREE';
  if (!agree.checked) agree.click();
  await new Promise((r) => setTimeout(r, 200));
  const otpInput = Array.from(panel.querySelectorAll('input')).find((i) => { const p = i.placeholder || ''; return p.indexOf('6 位数字验证码') >= 0 || p.indexOf('6-digit code') >= 0; });
  const submit = Array.from(panel.querySelectorAll('button')).find((b) => { const s = (b.textContent || '').trim(); return s === '登录' || s === 'Sign in'; });
  if (!otpInput || !submit) return 'NO_FIELD';
  otpInput.value = '654321';
  submit.click();
  for (let i = 0; i < 24; i++) {   // 轮询至多 ~9.6s：等 main() 重渲染出权益看板
    await new Promise((r) => setTimeout(r, 400));
    if (document.querySelectorAll('.uc-ent').length === 4) break;
  }
  const cards = document.querySelectorAll('.uc-ent').length;
  const planrow = !!document.querySelector('.uc-planrow');
  const sess = await chrome.storage.local.get('kt_session');   // 已登录态标志：signInEmailOtp 落盘会话
  const tok = sess.kt_session && sess.kt_session.token;
  return JSON.stringify({ cards, planrow, sessEmail: sess.kt_session && sess.kt_session.email, tokEnvelope: !!(tok && tok.indexOf('enc:v1:') === 0) });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $otpSignjs) | FromJson
  # 落盘令牌为 enc:v1 信封（§3.16「token 与密码登录同口径，客户端落盘 enc:v1」），明文不落盘
  Check 'otp sign-in: agree + 6-digit code submits -> logged-in dashboard renders (4 cards + plan row)' ($r.cards -eq 4 -and $r.planrow -and $r.sessEmail -eq 'otp@test.dev' -and $r.tokEnvelope) ($r | ConvertTo-Json -Compress)
  # ⑥ UI：切「账号密码」tab → 可见面板含密码字段、不含验证码字段（双 tab 往返无状态残留）
  Invoke-CdpEval $Port 'account' "(() => { chrome.storage.local.remove('kt_session'); location.reload(); return 'reloading'; })()" | Out-Null
  Start-Sleep -Seconds 3
  Wait-PageReady $Port 'account' | Out-Null
  $pwdBackjs = @"
(async () => {
  const otpTab = document.querySelector('.kt-tab[data-tab="otp"]');
  const pwdTab = document.querySelector('.kt-tab[data-tab="pwd"]');
  if (!otpTab || !pwdTab) return 'NO_TAB';
  pwdTab.click();
  await new Promise((r) => setTimeout(r, 300));
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return 'NO_PANEL';
  const pwdInput = panel.querySelector('input[type=password]');
  const otpInput = Array.from(panel.querySelectorAll('input')).find((i) => { const p = i.placeholder || ''; return p.indexOf('6 位数字验证码') >= 0 || p.indexOf('6-digit code') >= 0; });
  const forgot = panel.querySelector('.mx-forgot a');
  return JSON.stringify({
    pwdShown: !!pwdInput,
    otpAbsent: !otpInput,
    forgotThere: !!forgot,
    pwdTabActive: pwdTab.classList.contains('active')
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $pwdBackjs) | FromJson
  Check 'switch to pwd tab: password + forgot link visible, otp field absent' ($r.pwdShown -and $r.otpAbsent -and $r.forgotThere -and $r.pwdTabActive) ($r | ConvertTo-Json -Compress)

  # ---- K. 注册域名管控被拒旅程（CONTRACT §3.17，DOMAIN_NOT_ALLOWED；mock 增被拒分支） ----
  # ① 契约探针：sign-up 黑名单域名 blocked.test → 403 自封装 {error:{code,kind,message}}，message 含被拒域名；
  #    非黑名单域名 → 200 {token:null,user}（门控只拦名单内域名）
  $sdProbejs = @"
(async () => {
  const post = (payload) => fetch('$base/api/v2/auth/sign-up/email', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const bad = await post({ email: 'user@blocked.test', password: 'Passw0rdX', name: 'X' });
  const badJ = await bad.json();
  const ok = await post({ email: 'user@allowed.test', password: 'Passw0rdX', name: 'X' });
  const okJ = await ok.json();
  return JSON.stringify({
    stBad: bad.status, code: badJ && badJ.error && badJ.error.code, kind: badJ && badJ.error && badJ.error.kind,
    msg: badJ && badJ.error && badJ.error.message || '',
    stOk: ok.status, tokNull: !!(okJ && okJ.token === null), okEmail: !!(okJ && okJ.user && okJ.user.email === 'user@allowed.test')
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $sdProbejs) | FromJson
  Check 'sd mock: sign-up blocked.test -> 403 DOMAIN_NOT_ALLOWED kind=signup, message carries domain' ($r.stBad -eq 403 -and $r.code -eq 'DOMAIN_NOT_ALLOWED' -and $r.kind -eq 'signup' -and (Has $r 'msg' 'blocked.test')) ($r | ConvertTo-Json -Compress)
  Check 'sd mock: sign-up allowed.test -> 200 token:null user.email echoed (gate only blocks listed domains)' ($r.stOk -eq 200 -and $r.tokNull -and $r.okEmail) ($r | ConvertTo-Json -Compress)
  # ② UI 流：验证码登录 tab → 「注册新账号」内嵌面板 → 填黑名单邮箱/密码 → 点发送验证码
  #    → 服务端 message 红字直显（.kt-msg.error）+ 邮箱框 kt-invalid 红框（markSignupDenied）
  $sdUijs = @"
(async () => {
  const regLink = Array.from(document.querySelectorAll('#main a')).find((a) => {
    const s = (a.textContent || '').trim();
    return s === '注册新账号' || s === 'Create an account';
  });
  if (!regLink) return 'NO_LINK';
  regLink.click();
  await new Promise((r) => setTimeout(r, 200));
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return 'NO_PANEL';
  const email = panel.querySelector('input[type=email]');
  const pwds = panel.querySelectorAll('input[type=password]');
  const sendBtn = Array.from(panel.querySelectorAll('button')).find((b) => {
    const s = (b.textContent || '').trim();
    return s.indexOf('发送验证码') >= 0 || s.toLowerCase().indexOf('send code') >= 0;
  });
  if (!email || pwds.length < 2 || !sendBtn) return 'NO_FIELD';
  email.value = 'blocked@blocked.test';   // 域名 = mock 黑名单 blocked.test（§3.17 被拒分支）
  pwds[0].value = 'Passw0rdX';
  pwds[1].value = 'Passw0rdX';
  sendBtn.click();
  // 轮询至多 6s（SW 冷启动 sendMsg 重试退避约 1.8s + 请求耗时；不固定 sleep）
  let err = null;
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    err = document.querySelector('.kt-msg.error');
    if (err || email.classList.contains('kt-invalid')) break;
  }
  return JSON.stringify({
    marked: email.classList.contains('kt-invalid'),
    errText: err ? (err.textContent || '') : '',
    navHidden: document.querySelector('.kt-tabs').classList.contains('hidden'),
    msgAny: document.querySelectorAll('.kt-msg').length
  });
})()
"@
  $r = (Invoke-CdpEval $Port 'account' $sdUijs) | FromJson
  Check 'sd UI: blocked signup shows server message inline (kt-msg.error with domain) + email kt-invalid' ($r.marked -and (Has $r 'errText' 'blocked.test')) ($r | ConvertTo-Json -Compress)

  # ---- §K contract（UC-audit P1-1）：revoke-other-sessions 保留当前会话 ----
  # 直连 mock 探针（$base + Bearer sess-cur）：调用后列表仍含当前会话且 get-session 有效——
  # 证明插件/Web 端「登出其他设备」不再误用吊销全部的 /revoke-sessions
  $kjs = @"
(async () => {
  try {
    const h = { Authorization: 'Bearer mock-tok-1' };
    const before = await (await fetch('$base/api/v2/auth/list-sessions', { headers: h })).json();
    const r = await (await fetch('$base/api/v2/auth/revoke-other-sessions', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: '{}' })).json();
    const after = await (await fetch('$base/api/v2/auth/list-sessions', { headers: h })).json();
    const gs = await (await fetch('$base/api/v2/auth/get-session', { headers: h })).json();
    return JSON.stringify({
      before: before.length, status: r.status, after: after.length,
      allCurrent: after.every((s) => s.current === true),
      kept: after.length === before.length,
      alive: gs && gs.user ? gs.user.email : null
    });
  } catch (e) { return JSON.stringify({ error: String(e) }); }
})()
"@
  $k = (Invoke-CdpEval $Port 'account' $kjs) | FromJson
  # 状态无关强断言：长度不变（错的 /revoke-sessions 实现会连当前一起清 → kept=false 且会话死亡）
  Check 'contract: revoke-other-sessions keeps current session alive' ($k.status -eq $true -and $k.kept -and $k.allCurrent -and $k.alive -eq 'mock@test.dev') ($k | ConvertTo-Json -Compress)

} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { Stop-Process -Id $mock.Id -Force -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Milliseconds 800
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b39-uc-dashboard: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
# 失败项逐条点名（诊断用：Write-Host 在重定向下偶发丢行，落一行汇总保证可见）
if ($failed.Count -gt 0) { $failed | ForEach-Object { Write-Host ("FAILED-CHECK: " + $_.n + " :: " + $_.d) } }
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
