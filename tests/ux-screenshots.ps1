# Moox UX 审查截图管线：加载扩展 + 种子数据 + 逐页/逐视图截图到 gui-test-screenshots/ux-audit/
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\ux-screenshots.ps1 [-Port 9370]
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9370
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$outDir = Join-Path $ExtensionDir 'gui-test-screenshots\ux-audit'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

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

function Invoke-CdpShot([int]$P, [string]$UrlMatch, [string]$OutFile) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } |
    Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { Write-Host "SKIP(shots) $OutFile (no target)"; return }
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ct = [System.Threading.CancellationToken]::None
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait()
  $req = @{ id = 1; method = 'Page.captureScreenshot'; params = @{ format = 'png' } } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
  $buf = New-Object byte[] 16777216
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $out = $null
  while ($sw.Elapsed.TotalSeconds -lt 30) {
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
  if ($out -and $out.result.data) {
    [IO.File]::WriteAllBytes($OutFile, [Convert]::FromBase64String($out.result.data))
    Write-Host ("SHOT {0}" -f (Split-Path $OutFile -Leaf))
  } else { Write-Host "SKIP(shots) $OutFile" }
}

function Wait-Dom([int]$P, [string]$Js, [string]$Expect, [int]$Sec = 4) {
  for ($i = 0; $i -lt ($Sec * 4); $i++) {
    $v = Invoke-CdpEval $P 'moox.html' $Js
    if ("$v" -like "*$Expect*") { return $true }
    Start-Sleep -Milliseconds 250
  }
  return $false
}

function Wait-PageTarget([int]$P, [int]$Sec = 15) {
  for ($i = 0; $i -lt ($Sec * 2); $i++) {
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
      $pg = $list | Where-Object { $_.type -eq 'page' -and $_.url -like '*moox.html*' } | Select-Object -First 1
      if ($pg) { return $true }
    } catch {}
    Start-Sleep -Milliseconds 500
  }
  return $false
}

$tmpExt = Join-Path $env:TEMP ("moox-ux-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
robocopy $ExtensionDir $tmpExt /E /XD ".git" "artifacts" ".chromium-e2e" "node_modules" "server" "docs" "tests" "_scratch" "gui-test-screenshots" "images-scratch" /XF "*.zip" "*.log" "package.json" "package-lock.json" /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed: $LASTEXITCODE" }
$prof = Join-Path $env:TEMP ("moox-ux-prof-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$tmpExt", '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1440,900', '--hide-scrollbars' -PassThru
$extId = $null
try {
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $list = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list"
      $sw = $list | Where-Object { $_.type -eq 'service_worker' -and $_.url -like '*service_worker.js' } | Select-Object -First 1
      if ($sw) { $extId = ($sw.url -split '/')[2]; break }
    } catch {}
  }
  if (-not $extId) { throw 'extension not loaded' }
  Write-Host "extId=$extId"
  [void](Invoke-CdpEval $Port 'service_worker.js' "chrome.tabs.create({url:chrome.runtime.getURL('moox.html'),active:true}); 'opened'")
  if (-not (Wait-PageTarget $Port 15)) { throw 'page not found' }
  Start-Sleep -Seconds 2
  $pageUrl = "chrome-extension://$extId/moox.html"

  # ---- 种子数据：清单（多组多样）+ 稍后读（未读/已读/标签/备注/摘要）+ AI 会话 ----
  $jsSeed = @'
(async () => {
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open('keptab');
  const put = (rec) => new Promise((res, rej) => { const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').put(rec); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  const mk = (id, title, urls, extra = {}) => ({ _id: id, title, tabs: urls.map(([u, t]) => ({ url: u, title: t, favIconUrl: '', pinned: !!extra.pinned, muted: false })), urls: urls.map(x => x[0]), tags: extra.tags || [], time: Date.now() - (extra.age || 0), createdAt: Date.now() - (extra.age || 0) - 86400000, lock: !!extra.lock, star: !!extra.star, archived: !!extra.archived });
  await put(mk(1793000000001, '前端技术调研', [['https://developer.mozilla.org/zh-CN/docs/Web/JavaScript', 'JavaScript | MDN'], ['https://github.com/topics/webextension', 'webextension · GitHub Topics'], ['https://web.dev/learn/browser-extension/', 'Learn Browser Extension - web.dev']], { star: true, tags: ['前端'] }));
  await put(mk(1793000000002, '设计灵感', [['https://dribbble.com/shots/popular', 'Popular shots | Dribbble'], ['https://www.behance.net/galleries', 'Galleries | Behance']], { tags: ['设计'] }));
  await put(mk(1793000000003, '', [['https://news.ycombinator.com/', 'Hacker News'], ['https://lobste.rs/', 'Lobsters']], {}));
  await put(mk(1793000000004, '锁定的日常清单', [['https://mail.google.com/', 'Gmail'], ['https://calendar.google.com/', 'Google Calendar']], { lock: true }));
  await put(mk(1793000000005, '已归档：2024 年项目', [['https://example.com/archived', 'Archived project']], { archived: true }));
  for (let i = 0; i < 70; i++) { /* 大清单测试 ROW_CAP */ }
  await put(mk(1793000000006, '长清单（渲染上限测试）', Array.from({ length: 80 }, (_, i) => [`https://example.com/page-${i}`, `示例页面 ${i + 1}`]), {}));
  db.close();
  const rl = [
    { id: 'uxrl1', url: 'https://example.com/article-1', title: '深入理解浏览器渲染管线：从 DOM 到像素', addedAt: Date.now() - 3600000, readAt: 0, tags: ['前端', '性能'], note: '重点看合成层部分', aiSummary: '本文系统讲解渲染管线四阶段……' },
    { id: 'uxrl2', url: 'https://example.com/article-2', title: '2026 年前端工具链盘点', addedAt: Date.now() - 86400000, readAt: Date.now() - 3600000, tags: ['前端'], note: '', aiSummary: '' },
    { id: 'uxrl3', url: 'https://example.com/recipe', title: '周末菜谱：慢炖牛腩', addedAt: Date.now() - 172800000, readAt: 0, tags: ['生活'], note: '', aiSummary: '' },
    { id: 'uxrl4', url: 'https://example.com/paper', title: 'RAG 系统评测方法综述', addedAt: Date.now() - 259200000, readAt: 0, tags: ['AI'], note: '关注第 3 节指标', aiSummary: '' },
  ];
  await chrome.storage.local.set({ readlater: rl });
  await chrome.storage.local.set({ mooxAiSessions: [
    { id: 'uxai1', title: '浏览器扩展 MV3 迁移问题', createdAt: Date.now() - 86400000, updatedAt: Date.now() - 3600000, messages: [
      { role: 'user', content: 'MV3 的 service worker 休眠会导致哪些典型问题？', at: Date.now() - 86400001 },
      { role: 'assistant', content: '## 常见问题\n\n- **冷启动消息丢失**：`sendMessage` 时监听器未注册\n- **内存状态清零**：模块级变量重置\n- **alarm 替代 setTimeout**\n\n```js\nchrome.alarms.create("kt", { periodInMinutes: 5 });\n```\n\n`1` 行代码解决保活。', at: Date.now() - 86400000 }] },
    { id: 'uxai2', title: 'IndexedDB 事务自动提交陷阱', createdAt: Date.now() - 7200000, updatedAt: Date.now() - 7200000, messages: [
      { role: 'user', content: '为什么事务里 await 之后再用就报错？', at: Date.now() - 7200001 },
      { role: 'assistant', content: 'IndexedDB 事务在事件循环空转时自动提交，跨 await 复用同一事务会失效。', at: Date.now() - 7200000 }] },
  ], mooxAiActive: 'uxai1' });
  location.reload(); return 'seeded';
})()
'@
  $seed = Invoke-CdpEval $Port 'moox.html' $jsSeed
  Write-Host "seed=$seed"
  Start-Sleep -Seconds 3
  [void](Wait-PageTarget $Port 15)
  Start-Sleep -Seconds 2

  # ---- 逐页截图 ----
  $nav = {
    param($hash)
    [void](Invoke-CdpEval $Port 'moox.html' ("location.hash='" + $hash + "'; 'ok'"))
    Start-Sleep -Milliseconds 1800
  }

  & $nav '#/home';  Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux01-home-all.png')
  & $nav '#/home';  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.mx-sidenav button[data-view=trash]').click(); 'ok'"); Start-Sleep -Milliseconds 800; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux02-home-trash.png')
  & $nav '#/home';  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.mx-sidenav button[data-view=archived]').click(); 'ok'"); Start-Sleep -Milliseconds 800; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux03-home-archived.png')
  & $nav '#/home';  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.mx-sidenav button[data-view=all]').click(); 'ok'"); Start-Sleep -Milliseconds 800; [void](Invoke-CdpEval $Port 'moox.html' "const s=document.getElementById('mx-search'); s.value='tag:前端'; s.dispatchEvent(new Event('input',{bubbles:true})); 'ok'"); Start-Sleep -Milliseconds 900; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux04-home-search-tag.png')
  & $nav '#/home';  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.mx-sidenav button[data-view=all]').click(); 'ok'"); Start-Sleep -Milliseconds 800; [void](Invoke-CdpEval $Port 'moox.html' "const s=document.getElementById('mx-search'); s.value=''; s.dispatchEvent(new Event('input',{bubbles:true})); 'cleared'"); Start-Sleep -Milliseconds 900; [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.mx-actions button[data-act=more]').click(); 'ok'"); Start-Sleep -Milliseconds 600; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux05-home-moremenu.png')
  & $nav '#/readlater'; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux06-readlater.png')
  & $nav '#/readlater'; [void](Invoke-CdpEval $Port 'moox.html' "const p=document.querySelectorAll('.rl-pick'); p[0].click(); p[2].click(); 'ok'"); Start-Sleep -Milliseconds 500; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux07-readlater-batchbar.png')
  & $nav '#/ai'; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux08-ai.png')
  & $nav '#/ai'; [void](Invoke-CdpEval $Port 'moox.html' "document.getElementById('ai-sesspick-btn').click(); document.getElementById('ai-sesssearch').value='渲染'; document.getElementById('ai-sesssearch').dispatchEvent(new Event('input',{bubbles:true})); 'ok'"); Start-Sleep -Milliseconds 600; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux08b-ai-sesspick.png')
  & $nav '#/ai'; [void](Invoke-CdpEval $Port 'moox.html' "document.getElementById('ai-setbtn').click(); 'ok'"); Start-Sleep -Milliseconds 700; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux09-ai-settings.png')
  & $nav '#/account'; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux10-account-loggedout.png')

  # 设置页四个顶层 tab + general 四个分组
  & $nav '#/options'; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux11-options-general-appearance.png')
  [void](Invoke-CdpEval $Port 'moox.html' "const items=document.querySelectorAll('.mx-settings aside a.item'); if(items[1]) items[1].click(); 'ok'")
  [void](Wait-Dom $Port "(document.querySelector('.mx-settings .content h2')||{}).textContent" '系统')
  Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux12-options-general-system.png')
  $diag = Invoke-CdpEval $Port 'moox.html' "(function(){ try { const items=Array.from(document.querySelectorAll('.mx-settings aside a.item')); const x=items.find(a=>a.textContent.includes('标签浏览'))||items[2]; if(!x) return 'NO_X(count='+items.length+')'; x.click(); return 'clicked h2=' + ((document.querySelector('.mx-settings .content h2')||{}).textContent); } catch(e) { return 'ERR ' + e.message; } })()"
  Write-Host ("DIAG13 " + $diag)
  [void](Wait-Dom $Port "(document.querySelector('.mx-settings .content h2')||{}).textContent" '标签浏览')
  Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux13-options-general-tabs.png')
  [void](Invoke-CdpEval $Port 'moox.html' "(function(){ const items=Array.from(document.querySelectorAll('.mx-settings aside a.item')); const x=items.find(a=>a.textContent.includes('稍后阅读'))||items[3]; if(x) x.click(); return 'ok'; })()")
  [void](Wait-Dom $Port "(document.querySelector('.mx-settings .content h2')||{}).textContent" '稍后阅读')
  Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux14-options-general-readlater.png')
  [void](Invoke-CdpEval $Port 'moox.html' "location.hash='#/options?tab=ai'; 'ok'"); Start-Sleep -Milliseconds 1200; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux15-options-ai.png')
  [void](Invoke-CdpEval $Port 'moox.html' "document.getElementById('ai-skillbar') || (location.hash='#/ai'); 'n'"); Start-Sleep -Milliseconds 1200; [void](Invoke-CdpEval $Port 'moox.html' "document.getElementById('ai-skillbar').children[0].click(); 'ok'"); Start-Sleep -Milliseconds 400; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux19-ai-skillbar.png')
  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('[data-tab=account]').click(); 'ok'"); Start-Sleep -Milliseconds 800; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux16-options-account.png')
  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('[data-tab=data]').click(); 'ok'"); Start-Sleep -Milliseconds 800; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux17-options-data.png')

  # 亮色主题对照（主页 + 稍后读）
  & $nav '#/home';
  [void](Invoke-CdpEval $Port 'moox.html' "(async()=>{const got=await chrome.storage.local.get({settings:{}});const s=Object.assign({},got.settings);s.mxTheme={preset:'daylight',mode:'light',customAccent:''};await chrome.storage.local.set({settings:s});location.reload();return 'light'})()");
  Start-Sleep -Seconds 3; Invoke-CdpShot $Port 'moox.html' (Join-Path $outDir 'ux18-home-light.png')
  Write-Host 'ALL DONE'
}
finally {
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
    Where-Object { $_.CommandLine -like "*$prof*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $tmpExt, $prof -ErrorAction SilentlyContinue
}
