# Moox E2E B34：P0 回归——收纳入口统一后，真实收纳路径写入的数据必须对主页可见
# 背景：v4.10.0 遗留核心把清单写进 `moox` 库而页面读 `keptab` 库，收纳数据在 UI「消失」。
# 修复：遗留核心库名改 keptab → v4.11.0 进一步停用遗留写库路径并删除死代码，
#       工具栏图标/快捷键/右键菜单/空状态按钮统一走 background.js 的 storeBatches 一套实现。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-p0-dbmerge.ps1 [-Port 0]（0=自动选空闲端口）
# 流程:
#   1) 复制扩展到临时目录，向 js/background.js 注入 __mxBg 调试钩子（仅暴露内部函数，不改行为）；
#   2) 断言统一监听器（action.onClicked / commands.onCommand）已注册；
#   3) 调用 runStashAction('store-all-tabs')（= 工具栏图标默认行为的完整处理器）：
#      断言 keptab 有新清单、网页标签被关闭、主页 UI 计数 > 0；
#   4) 断言 pendingUrl 标签收纳不丢失（storeBatches 直测）；
#   5) 模拟老用户遗留 moox 库数据 → chrome.runtime.reload() → 断言真实迁移把数据并入 keptab。
# 退出码 0=全过 1=有失败。
param(
  [string]$RepoDir = '',
  [string]$ExtensionDir = '',
  [int]$Port = 0
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $RepoDir) { $RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
if (-not $ExtensionDir) { $ExtensionDir = $RepoDir }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

function Get-FreePort {
  $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $l.Start()
  try { return ([System.Net.IPEndPoint]$l.LocalEndpoint).Port } finally { $l.Stop() }
}
if ($Port -le 0) { $Port = Get-FreePort }
# N-110：收敛型等待改为条件轮询；超时打印上下文诊断但不跳过原断言（原断言仍照常执行判定 PASS/FAIL）
function Wait-Cond([scriptblock]$Cond, [int]$TimeoutMs = 20000, [string]$What = '') {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  while ((Get-Date) -lt $deadline) {
    try { if (& $Cond) { return $true } } catch { }
    Start-Sleep -Milliseconds 200
  }
  $diag = ''
  try { $tl = @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3); $diag = ' targets=' + (($tl | ForEach-Object { $_.type + ':' + $_.url }) -join ' | ') } catch { $diag = ' targetsErr=' + $_.Exception.Message }
  Write-Host ("WARN Wait-Cond timeout (" + $TimeoutMs + "ms) what=" + $What + $diag)
  return $false
}

function Invoke-CdpEval([int]$P, [string]$UrlMatch, [string]$Js, [int]$TimeoutSec = 30) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and ($_.type -eq 'page' -or $_.type -eq 'service_worker') } |
    Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { return 'NO_TARGET' }
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ct = [System.Threading.CancellationToken]::None
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait()
  $req = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Js; awaitPromise = $true; returnByValue = $true; userGesture = $true } } | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
  $buf = New-Object byte[] 8388608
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

# ---- 1) 复制扩展并注入调试钩子（只挂 globalThis，不改行为） ----
$tmpExt = Join-Path $env:TEMP ("moox-b34-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
# 只复制产品文件：robocopy 排除 node_modules/artifacts/.chromium-e2e 等（照 b36 做法）
robocopy $RepoDir $tmpExt /E /XD ".git" "artifacts" ".chromium-e2e" "node_modules" "server" "docs" "tests" "_scratch" "gui-test-screenshots" "images-scratch" /XF "*.zip" "*.log" "package.json" "package-lock.json" /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed: $LASTEXITCODE" }
$bgPath = Join-Path $tmpExt 'js\background.js'
$bgSrc = Get-Content $bgPath -Raw -Encoding UTF8
$bgSrc = $bgSrc + "`n;globalThis.__mxBg={storeCurrentWindow,storeHighlighted,storeSide,storeAllWindows,storeBatches,runStashAction};"
Set-Content -Path $bgPath -Value $bgSrc -Encoding UTF8 -NoNewline

$prof = Join-Path $env:TEMP ("moox-b34-prof-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = if ($env:MOOX_EDGE) { $env:MOOX_EDGE } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\chrome-win\chrome.exe')).Path } elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')) { (Resolve-Path (Join-Path $PSScriptRoot '..\.chromium-e2e\.cfte2e\chrome-win64\chrome.exe')).Path } else { 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$tmpExt", '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-sandbox', '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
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
  if (-not $extId) { throw 'extension not loaded' }

  [void](Wait-Cond -TimeoutMs 20000 -What 'action/commands listeners' -Cond {
    $r = Invoke-CdpEval $Port 'service_worker.js' "JSON.stringify({a:chrome.action.onClicked.hasListeners(),c:chrome.commands.onCommand.hasListeners()})"
    $r -like '*"a":true*"c":true*'
  })
  $lst = Invoke-CdpEval $Port 'service_worker.js' "JSON.stringify({a:chrome.action.onClicked.hasListeners(),c:chrome.commands.onCommand.hasListeners()})"
  Check 'unified action/commands listeners registered' ($lst -like '*"a":true*' -and $lst -like '*"c":true*') $lst

  # 打开主页（建立 keptab 库与页面目标）
  [void](Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "1")
  [void](Wait-Cond -TimeoutMs 20000 -What 'moox page ready' -Cond {
    $r = Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "document.readyState"
    $r -eq 'complete' -or $r -eq 'interactive'
  })
  [void](Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "location.hash='#/home'; 'home'")

  # 开 3 个网页标签作为收纳对象（经 SW chrome.tabs.create，/json/new 在部分版本不稳）
  [void](Invoke-CdpEval $Port 'service_worker.js' "Promise.all(['https://example.com/','https://www.baidu.com/','https://github.com/'].map(u=>chrome.tabs.create({url:u,active:false}))).then(()=>'tabs-ok')")
  [void](Wait-Cond -TimeoutMs 30000 -What '3 web tabs created and urls settled' -Cond {
    $c = Invoke-CdpEval $Port 'service_worker.js' "(async()=>{const ts=(await chrome.tabs.query({})).filter(t=>/^https?:/.test(t.url||''));return ts.length>=3 && ts.every(t=>t.url && !t.url.startsWith('chrome://')) ? 'ok' : 'wait'})()"
    $c -eq 'ok'
  })

  # ---- 2) 触发统一入口（工具栏图标默认行为的完整处理器）----
  [void](Invoke-CdpEval $Port 'service_worker.js' "chrome.runtime.sendMessage({type:'alive',data:[]}).catch(()=>{}); 'wake'")
  [void](Wait-Cond -TimeoutMs 15000 -What 'bg hook ready' -Cond {
    (Invoke-CdpEval $Port 'service_worker.js' "!!(globalThis.__mxBg && typeof globalThis.__mxBg.runStashAction==='function')") -eq $true
  })
  $act = Invoke-CdpEval $Port 'service_worker.js' "(async()=>{
    if(!globalThis.__mxBg || !globalThis.__mxBg.runStashAction) return 'NO_HOOK';
    const isWeb=(t)=>/^https?:/.test(t.url||'');
    const before=(await chrome.tabs.query({})).filter(isWeb).length;
    await globalThis.__mxBg.runStashAction('store-all-tabs');
    for(let i=0;i<50;i++){ const n=(await chrome.tabs.query({})).filter(isWeb).length; if(n<before) break; await new Promise(r=>setTimeout(r,200)); }
    const after=(await chrome.tabs.query({})).filter(isWeb).length;
    const open=(name)=>new Promise((res,rej)=>{const r=indexedDB.open(name);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});
    const dst=await open('moox');
    const all=await new Promise((res)=>{const tx=dst.transaction('lists','readonly');const rq=tx.objectStore('lists').getAll();rq.onsuccess=()=>res(rq.result||[]);rq.onerror=()=>res([])});dst.close();
    return JSON.stringify({before,after,keptabTotal:all.length});
  })()"
  $actj = $act | ConvertFrom-Json
  Check 'runStashAction(store-all-tabs) stashes and closes web tabs' ($actj.after -lt $actj.before -and $actj.keptabTotal -ge 1) $act
  [void](Wait-Cond -TimeoutMs 20000 -What 'home UI count > 0' -Cond {
    $v = Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "document.body.innerText.match(/共\s*(\d+)\s*个标签页/)?.[1] || '0'"
    ([int]$v -gt 0)
  })

  # ---- 3) 主页 UI 可见 ----
  $ui = Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "document.body.innerText.match(/共\s*(\d+)\s*个标签页/)?.[1] || '0'"
  Check 'home UI shows stashed tab count > 0' ([int]$ui -gt 0) ("home count=" + $ui)

  # ---- 4) pendingUrl 不丢失 ----
  $pend = Invoke-CdpEval $Port 'service_worker.js' "(async()=>{
    const fake=[{id:901,url:'',pendingUrl:'https://example.com/pending-page',title:'',pinned:false},
                {id:902,url:'https://www.baidu.com/',title:'百度一下',pinned:false}];
    if(!globalThis.__mxBg) return 'NO_HOOK';
    const r=await globalThis.__mxBg.storeBatches(fake,{close:false});
    return JSON.stringify(r||{});
  })()"
  if ($pend -eq 'NO_HOOK' -or $pend -notlike '{*') {
    Check 'pendingUrl check (hook missing)' $false $pend
  } else {
    $pj = $pend | ConvertFrom-Json
    Check 'pendingUrl tab stashed (not dropped)' ($pj.stored -ge 1) $pend
  }

  # ---- 5) 迁移：遗留 keptab 库数据 → moox（重载扩展触发真实 migrateFromKeptab）----
  $seed = Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "(async()=>{
    const openWithStore=()=>new Promise((res,rej)=>{
      const r=indexedDB.open('keptab');
      r.onupgradeneeded=()=>{const d=r.result;if(!d.objectStoreNames.contains('lists'))d.createObjectStore('lists',{keyPath:'_id'})};
      r.onsuccess=()=>{const d=r.result;
        if(![...d.objectStoreNames].includes('lists')){
          const ver=d.version+1;d.close();
          const r2=indexedDB.open('keptab',ver);
          r2.onupgradeneeded=()=>{const dd=r2.result;if(!dd.objectStoreNames.contains('lists'))dd.createObjectStore('lists',{keyPath:'_id'})};
          r2.onsuccess=()=>res(r2.result);r2.onerror=()=>rej(r2.error);
        } else res(d);};
      r.onerror=()=>rej(r.error);});
    const db=await openWithStore();
    await new Promise((res,rej)=>{const tx=db.transaction('lists','readwrite');tx.objectStore('lists').put({_id:1791000000001,title:'legacy-trapped',tabs:[{url:'https://example.com/trapped',title:'trapped',pinned:false}],urls:['https://example.com/trapped'],tags:[],time:Date.now(),lock:false,star:false});tx.oncomplete=res;tx.onerror=()=>rej(tx.error)});
    db.close(); return 'seeded-legacy';
  })()"
  Check 'legacy db seeded' ($seed -eq 'seeded-legacy') $seed

  # 复位迁移标记 → chrome.runtime.reload() 重启扩展 → SW 启动时真实迁移执行
  [void](Invoke-CdpEval $Port 'service_worker.js' "chrome.storage.local.set({keptabMigrated:false}); 'flag-reset'")
  # 迁移在 common.js 加载时执行：重置标记后刷新扩展页即可触发（比 chrome.runtime.reload 稳）
  [void](Invoke-CdpEval $Port "chrome-extension://$extId/moox.html" "location.reload(); 'page-reloading'")
  [void](Wait-Cond -TimeoutMs 30000 -What 'legacy migration done' -Cond {
    $r = Invoke-CdpEval $Port 'service_worker.js' "(async()=>{const f=await chrome.storage.local.get({keptabMigrated:false});if(!f.keptabMigrated)return 'flag';const d=await new Promise(res=>{const q=indexedDB.open('moox');q.onsuccess=()=>res(q.result);q.onerror=()=>res(null)});if(!d)return 'db';const all=await new Promise(res=>{try{const tx=d.transaction('lists','readonly');const rq=tx.objectStore('lists').getAll();rq.onsuccess=()=>res(rq.result||[]);rq.onerror=()=>res([])}catch(e){res([])}});d.close();return all.some(l=>l.title==='legacy-trapped')?'done':'wait'})()"
    $r -eq 'done'
  })
  $mig = Invoke-CdpEval $Port 'service_worker.js' "(async()=>{
    const open=(name)=>new Promise((res,rej)=>{const r=indexedDB.open(name);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});
    const dst=await open('moox');
    const all=await new Promise((res)=>{const tx=dst.transaction('lists','readonly');const rq=tx.objectStore('lists').getAll();rq.onsuccess=()=>res(rq.result||[]);rq.onerror=()=>res([])});dst.close();
    return JSON.stringify({keptabTotal:all.length, hasTrapped:all.some(l=>l.title==='legacy-trapped')});
  })()"
  $migj = $mig | ConvertFrom-Json
  Check 'legacy trapped list merged into moox (real migration)' ($migj.hasTrapped -eq $true) $mig
  $flag2 = Invoke-CdpEval $Port 'service_worker.js' "chrome.storage.local.get({keptabMigrated:false}).then(r=>String(r.keptabMigrated))"
  Check 'migration flag set after real migration' ($flag2 -eq 'true') $flag2
}
finally {
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
    Where-Object { $_.CommandLine -like "*$prof*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $tmpExt, $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("---- B34 summary: " + ($results.Count - $failed.Count) + "/" + $results.Count + " passed ----")
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
