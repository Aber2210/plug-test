# Moox E2E B36：稍后读阅读视图（v4.15.0 全文阅读，品类 table stakes）
# 流程: 种子 1 条未读条目（指向真实页面 https://example.com/）→ 点击标题打开阅读视图 →
#       断言覆盖层出现、正文提取成功、自动标记已读 → 关闭后覆盖层消失。
# P-114/P-103 改造：统一复用 tests/_harness.ps1 启动器与 CDP 工具，页内只同步操作、等待走 PS 墙钟，
# 任何异常也在 finally 后输出真实 B36 summary 并非零退出，不再 ConvertFrom-Json 未捕获崩溃早停。
# 退出码 0=全过 1=有失败。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 9362,
  [string]$Browser = ''
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }
function FromJson { param([Parameter(ValueFromPipeline = $true)] $raw) process { $s = "$raw"; if ([string]::IsNullOrWhiteSpace($s) -or $s -match '^(PAGE_ERR:|EVAL_TIMEOUT|NO_TARGET)') { return [pscustomobject]@{ __err = $s } }; try { return (ConvertFrom-Json -InputObject $s -ErrorAction Stop) } catch { return [pscustomobject]@{ __err = $s } } } }

. (Join-Path $PSScriptRoot '_harness.ps1')
if ($Browser) { $env:MOOX_EDGE = $Browser }

$ctx = $null
try {
  $ctx = Start-ExtBrowser -ExtensionDir $ExtensionDir -Port $Port
  $extId = $ctx.ExtId
  Check 'extension loaded (SW target)' ($null -ne $extId -and "$extId" -ne '') $extId

  [void](Open-ExtPage -Ctx $ctx -Path 'moox.html')
  Start-Sleep -Seconds 2
  $jsSeed = @'
(async () => {
  const rl = [{ id: 'b36-r1', url: 'https://example.com/', title: 'Example Domain 条目', addedAt: Date.now(), readAt: 0, tags: [], note: '', aiSummary: '' }];
  await chrome.storage.local.set({ readlater: rl });
  location.hash = '#/readlater'; location.reload(); return 'seeded';
})()
'@
  $seed = Invoke-CdpEval -Port $Port -UrlMatch 'moox.html' -Js $jsSeed
  Check 'readlater item seeded' ($seed -eq 'seeded') $seed
  Start-Sleep -Seconds 3

  $clickJs = "(() => { const a = document.querySelector('#rl-list .kt-item .title, #rl-list .title'); if (!a) return 'NO_TITLE'; a.click(); return 'clicked'; })()"
  $clickRes = Invoke-CdpEval -Port $Port -UrlMatch 'moox.html' -Js $clickJs
  $openJs = "(async () => { const r = document.querySelector('.mx-reader'); if (!r) return JSON.stringify({ open: false }); const paras = Array.from(r.querySelectorAll('.mx-reader-body p')).map(p => p.textContent); const { readlater } = await chrome.storage.local.get({ readlater: [] }); const it = readlater.find(x => x.id === 'b36-r1') || {}; return JSON.stringify({ open: true, paras: paras.length, hasBody: paras.join(' ').includes('documentation examples'), autoRead: it.readAt > 0, hasOriginal: !!Array.from(r.querySelectorAll('.mx-reader-ops button')).find(b => (b.textContent || '').indexOf('原网页') >= 0 || (b.textContent || '').indexOf('原页') >= 0 || (b.textContent || '').toLowerCase().includes('original')) }); })()"
  $open = $null
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 800
    $tmp = (Invoke-CdpEval -Port $Port -UrlMatch 'moox.html' -Js $openJs -TimeoutSec 15) | FromJson
    if ($null -ne $tmp -and $tmp.open) { $open = $tmp; if ($tmp.paras -ge 1 -and $tmp.hasBody) { break } }
  }
  if ($null -eq $open) { $open = [pscustomobject]@{ open = $false } }
  Check 'reader overlay opens with extracted article' ($clickRes -eq 'clicked' -and $open.open -and $open.paras -ge 1 -and $open.hasBody) ($open | ConvertTo-Json -Compress)
  Check 'reader marks item read automatically' ($open.autoRead -eq $true) ($open | ConvertTo-Json -Compress)
  Check 'reader has open-original action' ($open.hasOriginal -eq $true) ($open | ConvertTo-Json -Compress)

  $closeRes = Invoke-CdpEval -Port $Port -UrlMatch 'moox.html' -Js "(() => { const b = Array.from(document.querySelectorAll('.mx-reader-ops button')).find(x => (x.textContent || '').indexOf('关闭') >= 0 || (x.textContent || '').indexOf('Close') >= 0); if (!b) return 'NO_CLOSE_BTN'; b.click(); return 'clicked-close'; })()"
  Start-Sleep -Milliseconds 800
  $closed = Invoke-CdpEval -Port $Port -UrlMatch 'moox.html' -Js "(document.querySelectorAll('.mx-reader').length === 0)"
  Check 'reader closes cleanly' ($closeRes -eq 'clicked-close' -and ($closed -eq $true -or "$closed" -eq 'True' -or "$closed" -eq 'true')) ("close=$closeRes state=$closed")
} catch {
  Check 'suite completed without unhandled script exception' $false $_.Exception.Message
} finally {
  if ($ctx) { try { Stop-ExtBrowser -Ctx $ctx } catch {} }
}
$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("---- B36 summary: " + ($results.Count - $failed.Count) + "/" + $results.Count + " passed ----")
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
