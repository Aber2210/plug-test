# Moox E2E：B49 设置页分组彩色显示（专项；UI3/UI4 改版后更新）
# 需求（2026-11-13 用户）：分组彩色显示 + 子页名不显示 + 自定义强调色移入主题组空白处 +
# 分组提示语改组名右侧 ⓘ 悬停 + 数据管理拆「同步与备份」「云」两个子页（导出/导入本地拆组）。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b49-optgroups.ps1 [-Port 9425]
# 断言：子页分组结构/色系/横幅文案（含 ⓘ 图标）+ 强调色新位置 + 主题卡点击仍生效 +
#       深浅切换仍生效 + 数据管理双子页分组/本机角标 + 分区截图存档。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9425,
  [string]$ShotDir = ''   # 截图输出目录（默认 %TEMP%\moox-b49-shots）
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET|CDP_ERR:|NO_|NO_MORE|NO_CARD)') { return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { return [pscustomobject]@{ __err = $s } } } }

function Invoke-CdpEval([int]$P, [string]$UrlMatch, [string]$Js, [int]$TimeoutSec = 25) {
  # b47/b48 同款：无头定时器节流下 socket 偶发中断，重试 3 次
  for ($try = 1; $try -le 3; $try++) {
    try {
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
      if (-not $out) { if ($try -lt 3) { Start-Sleep -Milliseconds 600; continue }; return 'EVAL_TIMEOUT' }
      if ($out.result.exceptionDetails) { return 'PAGE_ERR: ' + $out.result.exceptionDetails.exception.description }
      return $out.result.result.value
    } catch { if ($try -ge 3) { return 'CDP_ERR: ' + $_.Exception.Message }; Start-Sleep -Milliseconds 600 }
  }
}

function Invoke-CdpShot([int]$P, [string]$UrlMatch, [string]$File, [int]$TimeoutSec = 20) {
  $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$P/json/list"
  $t = $targets | Where-Object { $_.url -like ("*" + $UrlMatch + "*") -and $_.type -eq 'page' } | Sort-Object { $_.url.Length } | Select-Object -First 1
  if (-not $t) { return 'NO_TARGET' }
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ct = [System.Threading.CancellationToken]::None
  $ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, $ct).Wait()
  $req = @{ id = 1; method = 'Page.captureScreenshot'; params = @{ format = 'png'; captureBeyondViewport = $true } } | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $ct).Wait() | Out-Null
  $buf = New-Object byte[] 20971520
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
  # Page.captureScreenshot 响应结构为 {result:{data}}（比 Runtime.evaluate 少一层 result.result）
  if ($out -and $out.result.data) {
    [IO.File]::WriteAllBytes($File, [Convert]::FromBase64String($out.result.data))
    return 'saved'
  }
  return 'SHOT_FAIL'
}

if (-not $ShotDir) { $ShotDir = Join-Path $env:TEMP 'moox-b49-shots' }
New-Item -ItemType Directory -Force -Path $ShotDir | Out-Null

# 取「当前可见 panel」内全部分组的 标题/色系 快照
$jsGroups = @'
(() => {
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  if (!panel) return JSON.stringify({ err: 'NO_PANEL' });
  const gs = [...panel.querySelectorAll(':scope .mx-optgroup')].map((g) => {
    const title = g.querySelector('.mx-optgroup-title');
    const cs = getComputedStyle(g);
    const tcs = title ? getComputedStyle(title) : null;
    return {
      cls: g.className.split(/\s+/).filter((c) => c !== 'mx-optgroup').join('+') || 'blue',
      text: title ? title.textContent.trim() : '',
      bd: cs.borderTopColor,
      tbg: tcs ? tcs.backgroundColor : '',
    };
  });
  return JSON.stringify({ n: gs.length, gs });
})()
'@

# 侧栏子页切换
$jsGoto = @'
((want) => {
  const items = [...document.querySelectorAll('.mx-settings aside a.item')];
  const a = items.find((x) => x.textContent.indexOf(want) >= 0);
  if (!a) return 'NO_ITEM:' + want;
  a.click(); return 'ok';
})('__WANT__')
'@

$prof = Join-Path $env:TEMP ("moox-b49-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
  if (-not $extId) { throw 'extension SW target not loaded within timeout' }
  $pageUrl = "chrome-extension://$extId/moox.html%23/options"
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?$pageUrl" | Out-Null
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    $pk = Invoke-CdpEval $Port 'moox.html' "document.querySelector('.kt-panel:not(.hidden)') ? 'ok' : 'wait'"
    if ($pk -eq 'ok') { break }
  }

  # ---- 1) 通用-外观：主题（blue）+ 显示（purple）两组，卡片/控件归位 ----
  $ap = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  Check 'appearance: 2 groups' ($ap.n -eq 2) ($ap | ConvertTo-Json -Compress)
  $g0 = if ($ap.gs -and @($ap.gs).Count -ge 1) { $ap.gs[0] } else { $null }
  $g1 = if ($ap.gs -and @($ap.gs).Count -ge 2) { $ap.gs[1] } else { $null }
  Check 'appearance: 主题(blue,含ⓘ) 显示(purple) 横幅+色系' (
    $null -ne $g0 -and $null -ne $g1 -and $g0.text.IndexOf('主题') -eq 0 -and $g0.cls -eq 'blue' -and
    $g1.text -eq '显示' -and $g1.cls -eq 'purple') ($ap.gs | ConvertTo-Json -Compress)
  Check 'appearance: 彩色边框/横幅底纹生效' (
    $null -ne $g0 -and $null -ne $g1 -and ($g0.bd -like '*91, 140, 255*') -and ($g1.bd -like '*192, 107, 255*') -and
    ($g0.tbg -like '*rgba*') -and ($g1.tbg -like '*rgba*')) "bd0=$($ap.gs[0].bd) bd1=$($ap.gs[1].bd)"
  $apPart = (Invoke-CdpEval $Port 'moox.html' @'
(() => {
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  const g1 = panel.querySelectorAll('.mx-optgroup')[0], g2 = panel.querySelectorAll('.mx-optgroup')[1];
  return JSON.stringify({
    gridInG1: !!g1.querySelector('.mx-themegrid'),
    accentRowInG1: !!g1.querySelector('.mx-theme-accent'),
    colorInG1: !!g1.querySelector('input[type=color]'),
    hintInG1: !!g1.querySelector('.mx-optgroup-title .mx-hinticon'),
    segInG2: !!g2.querySelector('.mx-seg'),
    colorInG2: !!g2.querySelector('input[type=color]'),
    cardsG2: g2.querySelectorAll('.mx-optcard').length,
    themeCards: g1.querySelectorAll('.mx-themecard').length,
  });
})()
'@) | FromJson
  Check 'appearance: 主题卡+强调色归主题组(UI3) / 模式独占显示组' (
    $apPart.gridInG1 -and $apPart.themeCards -ge 4 -and $apPart.accentRowInG1 -and $apPart.colorInG1 -and
    $apPart.hintInG1 -and $apPart.segInG2 -and (-not $apPart.colorInG2) -and $apPart.cardsG2 -eq 1) ($apPart | ConvertTo-Json -Compress)
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-appearance-dark.png')) + " b49-appearance-dark.png")

  # ---- 2) 主题卡点击仍生效（on 态迁移 + 横幅徽标跟随） ----
  $themeClick = (Invoke-CdpEval $Port 'moox.html' @'
(async () => {
  try {
    const g1 = document.querySelector('.kt-panel:not(.hidden)').querySelectorAll('.mx-optgroup')[0];
    const before = g1.querySelector('.mx-themecard.on');
    const beforeName = before ? before.querySelector('.nm').childNodes[0].textContent : '';
    const cards = [...g1.querySelectorAll('.mx-themecard')];
    const target = cards.find((c) => c !== before) || cards[0];
    const wantName = target.querySelector('.nm').childNodes[0].textContent;
    target.click();
    await new Promise((r) => setTimeout(r, 900));
    const on = g1.querySelector('.mx-themecard.on');
    const onName = on ? on.querySelector('.nm').childNodes[0].textContent : '';
    return JSON.stringify({ beforeName, wantName, onName, moved: onName === wantName && beforeName !== onName });
  } catch (e) { return JSON.stringify({ err: e.message }); }
})()
'@) | FromJson
  Check 'theme card click: on-state moved + badge follows' ($themeClick.moved -eq $true) ($themeClick | ConvertTo-Json -Compress)

  # ---- 3) 通用-系统：启动与收纳（green）/ 通用偏好（teal）/ 快捷键（orange） ----
  [void](Invoke-CdpEval $Port 'moox.html' ($jsGoto -replace '__WANT__', '系统'))
  Start-Sleep -Milliseconds 700
  $sy = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  Check 'system: 3 groups 启动与收纳/通用偏好/快捷键' (
    $sy.n -eq 3 -and $sy.gs[0].text -eq '启动与收纳' -and $sy.gs[0].cls -eq 'green' -and
    $sy.gs[1].text -eq '通用偏好' -and $sy.gs[1].cls -eq 'teal' -and
    $sy.gs[2].text.IndexOf('键盘快捷键') -ge 0 -and $sy.gs[2].cls -eq 'orange') ($sy.gs | ConvertTo-Json -Compress)
  $trashSel = (Invoke-CdpEval $Port 'moox.html' @'
(() => {
  const panel = document.querySelector('.kt-panel:not(.hidden)');
  const sel = [...panel.querySelectorAll('select')].find((s) => !!s.querySelector('option[value="90"]'));
  return sel && sel.selectedOptions[0] ? sel.selectedOptions[0].value : 'NONE';
})()
'@)
  Check 'system: trash select still renders (regression b35)' ("$trashSel" -eq '30') "$trashSel"
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-system.png')) + " b49-system.png")

  # ---- 4) 通用-标签浏览：标签（blue）/ 清单与分组（green） ----
  [void](Invoke-CdpEval $Port 'moox.html' ($jsGoto -replace '__WANT__', '标签浏览'))
  Start-Sleep -Milliseconds 700
  $tb = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  Check 'tabs: 2 groups 标签/清单与分组' (
    $tb.n -eq 2 -and $tb.gs[0].text -eq '标签' -and $tb.gs[0].cls -eq 'blue' -and
    $tb.gs[1].text -eq '清单与分组' -and $tb.gs[1].cls -eq 'green') ($tb.gs | ConvertTo-Json -Compress)
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-tabs.png')) + " b49-tabs.png")

  # ---- 5) 通用-稍后阅读：阅读与展示（blue）/ AI 助手（purple）/ 集成（orange，未登录锁定半透明） ----
  [void](Invoke-CdpEval $Port 'moox.html' ($jsGoto -replace '__WANT__', '稍后阅读'))
  Start-Sleep -Milliseconds 700
  $rl = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  $rlLock = (Invoke-CdpEval $Port 'moox.html' "document.querySelectorAll('.kt-panel:not(.hidden) .mx-optgroup')[2].style.opacity")
  Check 'readlater: 3 groups 阅读/AI/集成' (
    $rl.n -eq 3 -and $rl.gs[0].text -eq '阅读与展示' -and $rl.gs[0].cls -eq 'blue' -and
    $rl.gs[1].text -eq '✨ AI 助手' -and $rl.gs[1].cls -eq 'purple' -and
    $rl.gs[2].text.IndexOf('集成') -ge 0 -and $rl.gs[2].cls -eq 'orange') ($rl.gs | ConvertTo-Json -Compress)
  Check 'readlater: locked integ group dimmed (gate intact)' ("$rlLock" -eq '0.6') "opacity=$rlLock"
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-readlater.png')) + " b49-readlater.png")

  # ---- 6) 数据管理 tab（UI4）：「同步与备份」「云」两个子页 + 本机角标 ----
  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.kt-tab[data-tab=data]').click(); 'ok'")
  Start-Sleep -Milliseconds 700
  # 默认子页 = 同步与备份：WebDAV 同步(green) / 导出（本地）(orange) / 导入（本地）(purple)
  $dt = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  Check 'data: sync 子页 4 组 WebDAV/导出（本地）/导入（本地）/阅读缓存' (
    $dt.n -eq 4 -and $dt.gs[0].text.IndexOf('WebDAV') -ge 0 -and $dt.gs[0].cls -eq 'green' -and
    $dt.gs[1].text.IndexOf('导出（本地）') -ge 0 -and $dt.gs[1].cls -eq 'orange' -and
    $dt.gs[2].text.IndexOf('导入（本地）') -ge 0 -and $dt.gs[2].cls -eq 'purple' -and
    $dt.gs[3].text.IndexOf('阅读缓存') -ge 0 -and $dt.gs[3].cls -eq 'orange') ($dt.gs | ConvertTo-Json -Compress)
  $localTag = (Invoke-CdpEval $Port 'moox.html' @'
(() => {
  const gs = document.querySelectorAll('.kt-panel:not(.hidden) .mx-optgroup');
  const tags = [...gs].map((g) => {
    const t = g.querySelector('.mx-optgroup-title .zone-tag');
    return t ? t.textContent : '';
  });
  return JSON.stringify(tags);
})()
'@) | FromJson
  Check 'data: 本机 zone-tag on 导出/导入/阅读缓存 three groups' (
    "$($localTag[0])" -eq '' -and "$($localTag[1])" -eq '本机' -and "$($localTag[2])" -eq '本机' -and "$($localTag[3])" -eq '本机') ($localTag | ConvertTo-Json -Compress)
  # 切到「云」子页：服务器(blue) / 云服务(teal)，两组组名带 ⓘ 提示
  [void](Invoke-CdpEval $Port 'moox.html' "[...document.querySelectorAll('.mx-settings aside a.item')].find((a) => a.textContent.indexOf('云') >= 0).click(); 'ok'")
  Start-Sleep -Milliseconds 700
  $dc = (Invoke-CdpEval $Port 'moox.html' $jsGroups) | FromJson
  Check 'data: cloud 子页 2 组 服务器/云服务（含ⓘ）' (
    $dc.n -eq 2 -and $dc.gs[0].text.IndexOf('服务器') -eq 0 -and $dc.gs[0].cls -eq 'blue' -and
    $dc.gs[1].text.IndexOf('云服务') -ge 0 -and $dc.gs[1].cls -eq 'teal') ($dc.gs | ConvertTo-Json -Compress)
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-data.png')) + " b49-data.png")

  # ---- 7) 显示组：浅色切换仍即时生效（html.light + 截图存档） ----
  [void](Invoke-CdpEval $Port 'moox.html' "document.querySelector('.kt-tab[data-tab=general]').click(); 'ok'")
  Start-Sleep -Milliseconds 600
  # 明确回到「外观」子页（此前停留在稍后阅读子页，gs[1] 不是显示组）
  [void](Invoke-CdpEval $Port 'moox.html' "[...document.querySelectorAll('.mx-settings aside a.item')].find((a) => a.textContent.indexOf('外观') >= 0).click(); 'ok'")
  Start-Sleep -Milliseconds 600
  $lightSw = (Invoke-CdpEval $Port 'moox.html' @'
(async () => {
  const g2 = document.querySelector('.kt-panel:not(.hidden)').querySelectorAll('.mx-optgroup')[1];
  const btns = [...g2.querySelectorAll('.mx-seg button')];
  const light = btns.find((b) => b.textContent.indexOf('浅色') >= 0) || btns[1];
  light.click();
  await new Promise((r) => setTimeout(r, 900));
  return JSON.stringify({ light: document.documentElement.classList.contains('light') });
})()
'@) | FromJson
  Check 'display group: light switch applies instantly (html.light)' ($lightSw.light -eq $true) ($lightSw | ConvertTo-Json -Compress)
  Write-Host ("shot " + (Invoke-CdpShot $Port 'moox.html' (Join-Path $ShotDir 'b49-appearance-light.png')) + " b49-appearance-light.png")
  Write-Host ("shots dir: " + $ShotDir)
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b49-optgroups: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
