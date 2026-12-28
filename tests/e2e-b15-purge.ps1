# Moox E2E：B15 回收站超龄自动清理（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b15-purge.ps1 [-Port 9385]
# 流程: 无头 Edge -> 种子 3 条回收站条目（2 条超龄）+ 设 trashAutoPurgeDays=7 ->
#       消息 trash.purgeNow 触发 -> 断言超龄条目被彻底删除且写墓碑、未超龄保留 ->
#       开关关闭（0）时不清理。退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9385
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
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

$prof = Join-Path $env:TEMP ("moox-b15-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html" | Out-Null
  Start-Sleep -Seconds 2

  $seed = @'
(async () => {
  const tdb = await new Promise((res,rej)=>{ const r=indexedDB.open('moox-trash',1);
    r.onupgradeneeded=()=>{ const d=r.result; if(!d.objectStoreNames.contains('items')) d.createObjectStore('items',{keyPath:'_id'}); };
    r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); });
  const mk=(t,u)=>({url:u,title:t,favIconUrl:'',pinned:false,muted:false});
  const now = Date.now();
  const old8d = { _id:'9400011', data:{_id:9400011,title:'Old-8d',tabs:[],urls:[],tags:[],time:now-9*86400000,lock:false,star:false}, trashedAt: now - 8*86400000 };
  const old90d = { _id:'9400012', data:{_id:9400012,title:'Old-90d',tabs:[],urls:[],tags:[],time:now-100*86400000,lock:false,star:false}, trashedAt: now - 90*86400000 };
  const fresh = { _id:'9400013', data:{_id:9400013,title:'Fresh-1d',tabs:[],urls:[],tags:[],time:now-2*86400000,lock:false,star:false}, trashedAt: now - 1*86400000 };
  for (const e of [old8d, old90d, fresh]) await new Promise((res,rej)=>{ const tx=tdb.transaction('items','readwrite'); tx.objectStore('items').put(e); tx.oncomplete=res; });
  tdb.close();
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { trashAutoPurgeDays: '7' });
  await chrome.storage.local.set({ settings: next });
  return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'moox' $seed
  Check 'seed 3 trash entries + days=7' ($r -eq 'seeded') $r
  Start-Sleep -Seconds 2

  # 触发一次超龄清理（测试钩子消息）
  $pr = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const m = await import(chrome.runtime.getURL('js/common.js'));
  return JSON.stringify(await m.sendMsg('trash.purgeNow'));
})()
"@ | ConvertFrom-Json
  Check 'purge reports 2 expired' ($pr.data.purged -eq 2) ($pr | ConvertTo-Json -Compress)

  $after = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const tdb = await new Promise((res)=>{ const r=indexedDB.open('moox-trash',1); r.onsuccess=()=>res(r.result); });
  const left = await new Promise((res)=>{ const tx=tdb.transaction('items','readonly'); const g=tx.objectStore('items').getAll(); g.onsuccess=()=>res(g.result.map(x=>x.data.title)); tdb.close(); });
  const t = (await chrome.storage.local.get('mxListTombstones')).mxListTombstones || {};
  return JSON.stringify({ left: left, tombs: Object.keys(t).filter(k => k.startsWith('94000')) });
})()
"@ | ConvertFrom-Json
  Check 'only fresh entry remains' (($after.left -join ',') -eq 'Fresh-1d') ($after.left -join ',')
  Check 'tombstones written for purged ids' ($after.tombs -contains '9400011' -and $after.tombs -contains '9400012') ($after.tombs -join ',')

  # 关闭开关后不清理
  Invoke-CdpEval $Port 'moox' @"
(async () => {
  const got = await chrome.storage.local.get('settings');
  const next = Object.assign({}, got.settings || {}, { trashAutoPurgeDays: '0' });
  await chrome.storage.local.set({ settings: next });
  const m = await import(chrome.runtime.getURL('js/common.js'));
  return JSON.stringify(await m.sendMsg('trash.purgeNow'));
})()
"@ | Out-Null
  $after2 = Invoke-CdpEval $Port 'moox' @"
(async () => {
  const tdb = await new Promise((res)=>{ const r=indexedDB.open('moox-trash',1); r.onsuccess=()=>res(r.result); });
  const left = await new Promise((res)=>{ const tx=tdb.transaction('items','readonly'); const g=tx.objectStore('items').getAll(); g.onsuccess=()=>res(g.result.length); tdb.close(); });
  return JSON.stringify({ left: left });
})()
"@ | ConvertFrom-Json
  Check 'purge disabled (0) keeps entries' ($after2.left -eq 1) $after2.left

  # 设置页渲染断言
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html%23/options" | Out-Null
  # 新开 options 页 SPA 挂载 + 设置迁移为异步，改为条件轮询点击直到卡片渲染（原 Check 判据不变）
  $opt = 'WAIT_NAV'
  for ($i = 0; $i -lt 25; $i++) {
    try { $opt = Invoke-CdpEval $Port 'options' "(() => { const sys = Array.from(document.querySelectorAll('.mx-settings aside a.item')).find(a => a.textContent.includes('系统')); if (!sys) return 'WAIT_NAV'; sys.click(); const items = Array.from(document.querySelectorAll('.mx-optcard .t')); return items.some(x => x.textContent.includes('回收站自动清理')) ? 'rendered' : 'MISSING'; })()" } catch { $opt = 'WAIT_NAV' }
    if ($opt -eq 'rendered') { break }
    Start-Sleep -Milliseconds 400
  }
  Check 'options renders trash purge card' ($opt -eq 'rendered') $opt
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b15-purge: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
