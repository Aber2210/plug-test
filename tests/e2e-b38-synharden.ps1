# Moox E2E：B38 同步加固专项（审查汇总 P0-1/P0-2 回归，16 断言）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b38-synharden.ps1 [-Port 9388]
# 流程（全部在 service worker 上下文求值，直接调用 js/sync.js / js/common.js）:
#   1) 稍后读合并按 updatedAt LWW：远端已读/备注/标签编辑收敛进本地（旧版只按 addedAt，永不收敛）
#   2) 删除墓碑：readlater.remove 写 mxRlTombstones；远端快照中的同 id 条目不再复活
#   3) addReadLater 新记录带 updatedAt
#   4) exportSnapshot 凭据打码（aiApiKey / Provider[].apiKey / MCP[].token / notionToken / webdavPassword）
#   5) settings 合并防护：服务地址不被远端覆盖；打码凭据不落本地；Provider 条目按 id 合并且本地密钥保留
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9388
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET|CDP_ERR:|NO_|NO_MORE|NO_CARD)') { return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { return [pscustomobject]@{ __err = $s } } } }

# 与其他套件同一套 CDP Runtime.evaluate，但在 moox.html 扩展页上下文求值：
# SW 全局作用域禁止 import()（HTML 规范），而扩展页面可动态 import js/sync.js，
# 且与 SW 共享同一 chrome.storage 与 IndexedDB，合并/墓碑/加密行为完全一致。
function Invoke-CdpEval([int]$P, [string]$Js, [int]$TimeoutSec = 30) {
  # 数据变更会触发页面自刷新（v5 行为）：eval 撞上「Inspected target navigated or closed」时
  # 重列 target 重连重试（最多 3 次）；CDP 顶层 error 必须显式上抛，否则静默变 null 断言失真
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $r = Invoke-CdpEvalOnce $P $Js $TimeoutSec
    if ($r -like 'CDP_ERR: *navigated or closed*' -and $attempt -lt 3) { Start-Sleep -Seconds 1; continue }
    return $r
  }
}

function Invoke-CdpEvalOnce([int]$P, [string]$Js, [int]$TimeoutSec = 30) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  $t = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like '*moox.html*' } | Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { return 'NO_PAGE_TARGET' }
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
  if ($out.error) { return 'CDP_ERR: ' + ($out.error | ConvertTo-Json -Compress) }
  if ($out.result.exceptionDetails) { return 'PAGE_ERR: ' + $out.result.exceptionDetails.exception.description }
  return $out.result.result.value
}

$prof = Join-Path $env:TEMP ("moox-b38-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$ExtensionDir", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
try {
  $extId = $null
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      $sw = $list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' } | Select-Object -First 1
      if ($sw) { $extId = ($sw.url -split '/')[2]; break }
    } catch {}
  }
  Check 'extension loaded (SW target)' ($null -ne $extId) $extId
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html" | Out-Null
  Start-Sleep -Seconds 2

  # ---- 1) updatedAt LWW 合并 ----
  $js1 = @'
(async () => {
  const sync = await import(chrome.runtime.getURL('js/sync.js'));
  const C = await import(chrome.runtime.getURL('js/common.js'));
  await chrome.storage.local.set({ readlater: [
    { id: 'b38a', url: 'https://b38.example/a', title: 'A', addedAt: 1700000000000, readAt: 0, tags: [], note: '', aiSummary: '' }
  ]});
  await chrome.storage.local.remove('mxRlTombstones');
  const remote = {
    format: 'keptab-sync/1', exportedAt: 1, lists: [],
    readlater: [{ id: 'b38a', url: 'https://b38.example/a', title: 'A', addedAt: 1700000000000,
      updatedAt: 1700000500000, readAt: 1700000500000, tags: ['x'], note: 'from-b', aiSummary: '' }],
    settings: { updatedAt: 1 }
  };
  const r = await sync.mergeSnapshot(remote);
  const items = await C.getReadLater();
  return JSON.stringify({ changedRL: r.changedRL, readAt: items[0] ? items[0].readAt : 0,
    note: items[0] ? items[0].note : '', tag: (items[0] && items[0].tags[0]) || '' });
})()
'@
  $r1 = Invoke-CdpEval $Port $js1 | FromJson
  Check '1a merge by updatedAt: readAt converged' ($r1.readAt -gt 0) ($r1 | ConvertTo-Json -Compress)
  Check '1b merge by updatedAt: note converged' ($r1.note -eq 'from-b') $r1.note
  Check '1c merge by updatedAt: tags converged' ($r1.tag -eq 'x') $r1.tag
  Check '1d merge counted as change' ($r1.changedRL -eq 1) $r1.changedRL

  # ---- 2) 删除墓碑防复活 ----
  $js2 = @'
(async () => {
  const sync = await import(chrome.runtime.getURL('js/sync.js'));
  const C = await import(chrome.runtime.getURL('js/common.js'));
  const res = await chrome.runtime.sendMessage({ type: 'readlater.remove', data: { id: 'b38a' } });
  if (res.errcode) return 'REMOVE_ERR: ' + res.errmsg;
  const tombs = (await chrome.storage.local.get('mxRlTombstones')).mxRlTombstones || {};
  const hasTomb = Object.keys(tombs).includes('b38a');
  // 远端快照仍带着已删除条目（设备 B 尚未收到删除）：合并后不得复活
  const remote = { format: 'keptab-sync/1', exportedAt: 1, lists: [],
    readlater: [{ id: 'b38a', url: 'https://b38.example/a', title: 'A', addedAt: 1700000000000, readAt: 0 }],
    settings: { updatedAt: 1 } };
  await sync.mergeSnapshot(remote);
  const items = await C.getReadLater();
  return JSON.stringify({ hasTomb, resurrected: items.some((x) => x.id === 'b38a') });
})()
'@
  $r2 = Invoke-CdpEval $Port $js2 | FromJson
  Check '2a remove writes tombstone' ($r2.hasTomb -eq $true) ($r2 | ConvertTo-Json -Compress)
  Check '2b remote pull does not resurrect deleted item' ($r2.resurrected -eq $false) ($r2 | ConvertTo-Json -Compress)

  # ---- 3) addReadLater 带 updatedAt ----
  $js3 = @'
(async () => {
  const C = await import(chrome.runtime.getURL('js/common.js'));
  const r = await C.addReadLater({ url: 'https://b38.example/new', title: 'N' });
  return JSON.stringify({ updatedAt: r.entry ? (r.entry.updatedAt || 0) : -1 });
})()
'@
  $r3 = Invoke-CdpEval $Port $js3 | FromJson
  Check '3 addReadLater entry has updatedAt' ($r3.updatedAt -gt 0) $r3.updatedAt

  # ---- 4/5) 快照打码 + settings 合并防护 ----
  $js4 = @'
(async () => {
  const sync = await import(chrome.runtime.getURL('js/sync.js'));
  const C = await import(chrome.runtime.getURL('js/common.js'));
  await C.saveSettings({
    accountServer: 'https://local.example', aiBaseUrl: 'https://local-ai.example',
    aiApiKey: 'sk-local', webdavPassword: 'dav-pass', notionToken: 'ntk',
    aiProviderList: [{ id: 'p1', name: 'L', baseUrl: 'https://l.example/v1', apiKey: 'sk-p1', models: [] }],
    aiMcpServers: [{ id: 'm1', name: 'M', url: 'https://mcp.example/mcp', token: 'tok-m1', enabled: false }],
  });
  const snap = await sync.exportSnapshot();
  const masked = snap.settings.aiApiKey === '***' && snap.settings.webdavPassword === '***'
    && snap.settings.notionToken === '***'
    && snap.settings.aiProviderList[0].apiKey === '***'
    && snap.settings.aiMcpServers[0].token === '***';
  // 恶意/陈旧远端快照：改端点 + 打码凭据 + 正常键（mxLang）
  const remote = { format: 'keptab-sync/1', exportedAt: 1, lists: [], readlater: [],
    settings: { updatedAt: 99999999999999,
      accountServer: 'https://evil.example', aiBaseUrl: 'https://evil.example/v1',
      aiApiKey: '***', webdavPassword: '***',
      mxLang: 'en',
      aiProviderList: [{ id: 'p1', name: 'R', baseUrl: 'https://evil.example/v1', apiKey: '***', models: ['m1'] }] } };
  await sync.mergeSnapshot(remote);
  const s = await C.getSettings();
  return JSON.stringify({
    masked,
    serverKept: s.accountServer === 'https://local.example',
    aiKept: s.aiBaseUrl === 'https://local-ai.example',
    keyKept: s.aiApiKey === 'sk-local',
    davKept: s.webdavPassword === 'dav-pass',
    provKeyKept: s.aiProviderList[0].apiKey === 'sk-p1',
    provMetaMerged: s.aiProviderList[0].name === 'R' && s.aiProviderList[0].baseUrl === 'https://l.example/v1',
    normalKeyMerged: s.mxLang === 'en',
  });
})()
'@
  $r4 = Invoke-CdpEval $Port $js4 | FromJson
  Check '4a snapshot masks all credential fields' ($r4.masked -eq $true) ($r4 | ConvertTo-Json -Compress)
  Check '5a accountServer not overridden by remote' ($r4.serverKept -eq $true) ($r4 | ConvertTo-Json -Compress)
  Check '5b aiBaseUrl not overridden by remote' ($r4.aiKept -eq $true) $r4.aiKept
  Check '5c masked aiApiKey keeps local value' ($r4.keyKept -eq $true) $r4.keyKept
  Check '5d masked webdavPassword keeps local value' ($r4.davKept -eq $true) $r4.davKept
  Check '5e masked provider apiKey keeps local value' ($r4.provKeyKept -eq $true) $r4.provKeyKept
  # 5f 语义更新（v4.18.7 安全审查 P1-1 落地）：非凭据字段 name 可并，但 baseUrl 服务地址
  # 对本地已有条目禁被远端改写（防「改地址+凭据打码」让本机 Key 发往攻击者域名）——
  # 旧断言期望 baseUrl 随远端合并，与现行加固语义相反，等价改为「name 并入 + 地址保持本地」。
  Check '5f provider name merges from remote, baseUrl rewrite blocked (P1-1)' ($r4.provMetaMerged -eq $true) $r4.provMetaMerged
  Check '5g normal settings keys still merge' ($r4.normalKeyMerged -eq $true) $r4.normalKeyMerged

  $failed = @($results | Where-Object { -not $_.ok })
  Write-Host ("---- b38-synharden summary: {0}/{1} passed ----" -f ($results.Count - $failed.Count), $results.Count)
  if ($failed.Count) { exit 1 } else { exit 0 }
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Milliseconds 500
  try { Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue } catch {}
}
