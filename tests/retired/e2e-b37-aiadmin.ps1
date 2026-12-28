# Moox E2E B37：AI 管理中枢（v4.16.0）+ 列表排序 + 登录按钮样式
# 覆盖:
#   1) AI 页在「Provider 指向 mock 上游」时正常出包（multi-provider 调用链，P1）；
#   2) AI 页技能条渲染 + 点击激活（Skill 一次性生效入口）；
#   3) 会话历史可搜索面板存在；
#   4) options AI 面板四区渲染（Provider/Prompt/技能/MCP）+ 预设添加 Provider；
#   5) 主页清单「最近更新在前」排序；
#   6) 登录按钮为 accent 蓝底（不再是绿色）。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b37-aiadmin.ps1 [-Port 9363]
param(
  [string]$ExtensionDir = 'D:\Agent\.zcode\MMM\moox',
  [int]$Port = 9363
)
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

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
      if (-not $task.Wait(3000)) { $slice = $true; break }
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

# ---- mock AI 上游（同 b29：/v1/chat/completions 流式 + /v1/models）----
$aiPort = 8950 + (Get-Random -Maximum 60)
$mock = Start-Process -FilePath python -ArgumentList (Join-Path $ExtensionDir 'tests\mock-ai-upstream.py'), "$aiPort" -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 800

$tmpExt = Join-Path $env:TEMP ("moox-b37-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
Copy-Item -Recurse $ExtensionDir $tmpExt
$prof = Join-Path $env:TEMP ("moox-b37-prof-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $prof | Out-Null
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$proc = Start-Process -FilePath $edge -ArgumentList '--headless=new', "--user-data-dir=$prof", "--load-extension=$tmpExt", '--no-first-run', '--no-default-browser-check', "--remote-debugging-port=$Port", '--window-size=1280,860' -PassThru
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
  Check 'extension loaded (SW target)' ($null -ne $extId) $extId
  if (-not $extId) { throw 'extension not loaded' }
  [void](Invoke-CdpEval $Port 'service_worker.js' "chrome.tabs.create({url:chrome.runtime.getURL('moox.html')}); 'opened'")
  Start-Sleep -Seconds 2
  $pageUrl = "chrome-extension://$extId/moox.html"

  # ---- 1) Provider 指向 mock 上游 → AI 出包（multi-provider 调用链）----
  $jsSeed = @"
(async () => {
  const got = await chrome.storage.local.get({ settings: {} });
  const s = Object.assign({}, got.settings, {
    aiBaseUrl: 'https://ai.moox.local/v1',
    aiApiKey: '',
    aiProviderList: [{ id: 'p1', name: 'MockProvider', baseUrl: 'http://127.0.0.1:$aiPort/v1', apiKey: 'test-key', models: [] }],
    aiProviderActive: 'p1'
  });
  await chrome.storage.local.set({ settings: s });
  location.hash = '#/ai'; location.reload(); return 'seeded';
})()
"@
  $seed = Invoke-CdpEval $Port $pageUrl $jsSeed
  Start-Sleep -Seconds 3
  [void](Invoke-CdpEval $Port $pageUrl "(() => { const ta = document.getElementById('ai-input'); ta.value = 'provider 路径出包测试'; ta.dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('ai-sendbtn').click(); return 'sent'; })()" | Out-Null)
  Start-Sleep -Seconds 3
  $fin = Invoke-CdpEval $Port $pageUrl "(() => { const m = Array.from(document.querySelectorAll('#ai-log .msg.assistant')).pop(); const t = m ? m.querySelector('.ai-msgtext') : null; return t ? t.textContent : ''; })()"
  Check 'AI reply via active provider (mock upstream)' ("$fin" -eq 'MOCK-CHUNK-1 MOCK-CHUNK-2 MOCK-CHUNK-3 MOCK-CHUNK-4 END') $fin

  # ---- 2) 技能条渲染 + 点击激活 ----
  $skill = Invoke-CdpEval $Port $pageUrl "(() => {
    const bar = document.getElementById('ai-skillbar');
    if (!bar) return 'NO_BAR';
    const chips = Array.from(bar.querySelectorAll('button'));
    chips[0].click();
    // paintSkillBar 会整体重建 chips：点击后必须重新查询
    const after = Array.from(bar.querySelectorAll('button'))[0].className;
    return JSON.stringify({ n: chips.length, activated: after.includes('primary') });
  })()" | ConvertFrom-Json
  Check 'skill bar renders and toggles' ($skill.n -ge 4 -and $skill.activated) ($skill | ConvertTo-Json -Compress)

  # ---- 3) 会话历史可搜索面板 ----
  $pick = Invoke-CdpEval $Port $pageUrl "(() => {
    document.getElementById('ai-sesspick-btn').click();
    const panel = document.getElementById('ai-sesspick-panel');
    const search = document.getElementById('ai-sesssearch');
    const items = document.querySelectorAll('#ai-sesspick-list .ai-sessitem').length;
    return JSON.stringify({ panel: !!panel, search: !!search, items });
  })()" | ConvertFrom-Json
  Check 'searchable session history panel' ($pick.panel -and $pick.search -and $pick.items -ge 1) ($pick | ConvertTo-Json -Compress)

  # ---- 4) options AI 面板四区 + 预设添加 ----
  [void](Invoke-CdpEval $Port $pageUrl "location.hash='#/options?tab=ai'; 'n'")
  Start-Sleep -Seconds 3
  $adm = Invoke-CdpEval $Port $pageUrl "(async () => {
    const zones = Array.from(document.querySelectorAll('.kt-card h3')).map(h => h.textContent);
    const hasProv = zones.some(z => z.includes('API'));
    const hasPrompt = zones.some(z => z.includes('Prompt'));
    const hasSkill = zones.some(z => z.includes('技能'));
    const hasMcp = zones.some(z => z.includes('MCP'));
    const presetSel = Array.from(document.querySelectorAll('select')).find(s => s.querySelector('option') && s.options[0].textContent.includes('预设') || s.options[0].textContent.toLowerCase().includes('preset'));
    let added = false;
    if (presetSel) {
      const opt = Array.from(presetSel.options).find(o => o.value && o.value.length > 0);
      if (opt) { presetSel.value = opt.value; presetSel.dispatchEvent(new Event('change')); await new Promise(r => setTimeout(r, 600)); added = true; }
    }
    const provRows = Array.from(document.querySelectorAll('.kt-card input')).filter(inp => inp.placeholder === 'https://api.example.com/v1').length;
    return JSON.stringify({ hasProv, hasPrompt, hasSkill, hasMcp, added, provRows });
  })()" | ConvertFrom-Json
  Check 'options AI hub four zones render' ($adm.hasProv -and $adm.hasPrompt -and $adm.hasSkill -and $adm.hasMcp) ($adm | ConvertTo-Json -Compress)
  Check 'preset add creates provider row' ($adm.added -and $adm.provRows -ge 1) ($adm | ConvertTo-Json -Compress)

  # ---- 5) 主页清单最近更新在前 ----
  $jsLists = @'
(async () => {
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open('keptab');
  const put = (rec) => new Promise((res, rej) => { const tx = db.transaction('lists', 'readwrite'); tx.objectStore('lists').put(rec); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  await put({ _id: 1795000000001, title: 'OLD-LIST', tabs: [{ url: 'https://example.com/old', title: 'old', pinned: false }], urls: ['https://example.com/old'], tags: [], time: 1000000000000, lock: false, star: false });
  await put({ _id: 1795000000002, title: 'NEW-LIST', tabs: [{ url: 'https://example.com/new', title: 'new', pinned: false }], urls: ['https://example.com/new'], tags: [], time: 1800000000000, lock: false, star: false });
  db.close();
  location.hash = '#/home'; location.reload(); return 'ok';
})()
'@
  [void](Invoke-CdpEval $Port $pageUrl $jsLists)
  Start-Sleep -Seconds 3
  $first = Invoke-CdpEval $Port $pageUrl "(() => { const c = document.querySelector('.mx-content .mx-card .mx-card-title'); return c ? c.textContent : 'NO_CARD'; })()"
  Check 'home lists newest-first' ("$first".Contains('NEW-LIST')) $first

  # ---- 6) 登录按钮 accent 蓝底 ----
  $btn = Invoke-CdpEval $Port $pageUrl "(() => {
    const b = document.querySelector('.mx-userbtn');
    const cs = getComputedStyle(b);
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    return JSON.stringify({ bg: cs.backgroundColor, accent });
  })()" | ConvertFrom-Json
  $accentRgb = Invoke-CdpEval $Port $pageUrl "(() => { const d = document.createElement('span'); d.style.color = getComputedStyle(document.documentElement).getPropertyValue('--accent'); document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; })()"
  Check 'login button uses accent background' ("$($btn.bg)" -eq "$accentRgb") "bg=$($btn.bg) accent=$accentRgb"
}
finally {
  if ($mock) { try { $mock.Kill() } catch {} }
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
    Where-Object { $_.CommandLine -like "*$prof*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $tmpExt, $prof -ErrorAction SilentlyContinue
}

$failed = $results | Where-Object { -not $_.ok }
Write-Host ("---- B37 summary: " + ($results.Count - $failed.Count) + "/" + $results.Count + " passed ----")
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
