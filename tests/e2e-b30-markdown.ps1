# Moox E2E：B30 AI 助手 Markdown 渲染 + 代码高亮（专项）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\e2e-b30-markdown.ps1 [-Port 9540]
# 流程: 无头 Edge -> options 页种子 mooxAiSessions（assistant 消息含富 Markdown + XSS 探针）->
#       打开 #/ai 断言白名单渲染/代码高亮/复制委托/用户气泡纯文本/版本号。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9540
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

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

$prof = Join-Path $env:TEMP ("moox-b30-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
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

  # 先开 options 页作为扩展上下文做种子（避免 #/ai 开页后 reload 掐 CDP）
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html%23/options" | Out-Null
  Start-Sleep -Seconds 2

  $seed = @'
(async () => {
  const NL = String.fromCharCode(10);
  const md = [
    '## 标题二',
    '**加粗** 与 *斜体* 与 ~~删除~~ 与 `inline code`',
    '- 列表一',
    '- 列表二',
    '> 引用行',
    '[链接](https://example.com/x)',
    '```js',
    '// 注释行',
    'const s = "hello";',
    '```',
    '<img src=x onerror="window.__xss=1">'
  ].join(NL);
  const sess = { id: 'md1', title: 'MD', createdAt: 1700000000000, updatedAt: 1700000000000, messages: [
    { role: 'user', content: '<b>raw</b> 用户原文', at: 1700000000001 },
    { role: 'assistant', content: md, at: 1700000000002 }
  ] };
  // v4.17 起 AI 页有登录门（aipage main: auth.session 探测，无会话渲染登录引导页）。
  // 本套件只测 Markdown 渲染，不测登录旅程（b29 已覆盖）——种一个旧明文 token 的
  // 会话过门（decryptSecret 对非 enc:v1 前缀原样放行，与线上数据兼容语义一致）。
  await chrome.storage.local.set({
    mooxAiSessions: [sess], mooxAiActive: 'md1',
    kt_session: { email: 'md@test.dev', token: 'e2e-md-legacy-plain', loginAt: Date.now(), mode: 'remote' }
  });
  return 'seeded';
})()
'@
  $r = Invoke-CdpEval $Port 'options' $seed
  Check 'seed markdown session' ($r -eq 'seeded') $r

  # 打开 AI 助手页，轮询等登录门（auth.session 探测带 3 次重试）+ 工作区渲染就绪
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$Port/json/new?chrome-extension://$extId/moox.html%23/ai" | Out-Null
  $ready = 'NO_MD'
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    $ready = Invoke-CdpEval $Port 'ai' "(() => document.querySelector('#ai-log .msg.assistant .ai-msgtext.ai-md') ? 'ready' : 'NO_MD')()"
    if ($ready -eq 'ready') { break }
  }
  Check 'ai workspace passed login gate' ($ready -eq 'ready') $ready

  # 渲染白名单断言（一次取全）
  $st = Invoke-CdpEval $Port 'ai' @'
(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const body = q('#ai-log .msg.assistant .ai-msgtext.ai-md');
  if (!body) return JSON.stringify({ fatal: 'no .ai-md' });
  const codeBtn = q('.ai-code-copy');
  return JSON.stringify({
    strong: !!q('.ai-md strong'),
    em: !!q('.ai-md em'),
    del: !!q('.ai-md del'),
    inline: !!q('.ai-md .ai-inline'),
    li: qa('.ai-md li').length,
    quote: !!q('.ai-md blockquote'),
    link: !!q('.ai-md a[href="https://example.com/x"]'),
    h: !!q('.ai-md h4'),
    code: qa('.ai-md .ai-code').length,
    kw: (q('.ai-md .ai-kw') || {}).textContent || '',
    cmt: (q('.ai-md .ai-cmt') || {}).textContent || '',
    str: (q('.ai-md .ai-str') || {}).textContent || '',
    copyBtn: !!codeBtn,
    dataCode: codeBtn ? codeBtn.getAttribute('data-code') : '',
    imgInMd: qa('.ai-md img').length,
    xss: window.__xss === undefined ? 'clean' : 'HIT',
    userPlain: (() => { const u = q('#ai-log .msg.user .ai-msgtext'); return u ? { isMd: u.classList.contains('ai-md'), text: u.textContent } : { fatal: 'no user bubble' }; })()
  });
})()
'@ | ConvertFrom-Json
  if ($st.fatal) { Check 'markdown rendered' $false $st.fatal } else {
    Check 'whitelist strong/em/del/inline' ($st.strong -and $st.em -and $st.del -and $st.inline) ($st | ConvertTo-Json -Compress)
    Check 'list items rendered (2)' ($st.li -eq 2) $st.li
    Check 'quote/link/heading rendered' ($st.quote -and $st.link -and $st.h) ($st | ConvertTo-Json -Compress)
    Check 'code block + kw/cmt highlight' ($st.code -eq 1 -and "$($st.kw)" -like '*const*' -and "$($st.cmt)" -like '*注释行*') ("kw=" + $st.kw + " cmt=" + $st.cmt)
    Check 'string literal roundtrip (decode fix)' ("$($st.str)" -eq '"hello"') "str=[$($st.str)]"
    Check 'copy button present with data-code' ($st.copyBtn -and "$($st.dataCode)".Contains('const s = ') -and "$($st.dataCode)".Contains('hello')) ("data=" + $st.dataCode)
    Check 'raw HTML escaped (no img, no xss)' ($st.imgInMd -eq 0 -and $st.xss -eq 'clean') ("img=" + $st.imgInMd + " xss=" + $st.xss)
    Check 'user bubble stays plain text' (-not $st.userPlain.isMd -and "$($st.userPlain.text)".Contains('<b>raw</b>')) ($st.userPlain | ConvertTo-Json -Compress)
  }

  # 复制委托：stub clipboard 后点击，断言 __copied 与 toast
  $stub = Invoke-CdpEval $Port 'ai' "(() => { try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.__copied = t; } }, configurable: true }); return 'stubbed'; } catch (e) { return 'ERR:' + e.message; } })()"
  Check 'clipboard stubbed' ($stub -eq 'stubbed') $stub
  Invoke-CdpEval $Port 'ai' "document.querySelector('.ai-code-copy').click(); 'clicked'" | Out-Null
  Start-Sleep -Milliseconds 600
  $cp = Invoke-CdpEval $Port 'ai' "JSON.stringify({ copied: window.__copied, toast: (document.querySelector('.kt-toast')||{}).textContent || '' })" | ConvertFrom-Json
  Check 'delegated copy carries code text' ("$($cp.copied)".Contains('const s =') -and "$($cp.copied)".Contains('hello')) ("copied=[" + $cp.copied + "]")
  Check 'copy toast shown' ("$($cp.toast)".Contains('已复制') -or "$($cp.toast)".ToLower().Contains('copied')) $cp.toast

  # 版本
  $mv = Invoke-CdpEval $Port 'options' "chrome.runtime.getManifest().version"
  # 与仓库 manifest 比对（不钉死版本号，升版免改测试）
  $mvExpected = (Get-Content (Join-Path $ExtensionDir 'manifest.json') -Raw | ConvertFrom-Json).version
  Check "manifest = $mvExpected" ($mv -eq $mvExpected) $mv
} finally {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

# @() 包裹：仅 1 条失败时 Where-Object 返回标量哈希表，其 .Count 是键数（3）而非失败数
$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("===== e2e-b30-markdown: {0} passed / {1} failed =====" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
