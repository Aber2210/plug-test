# Moox 静态校验：nav-boot.js 文案镜像与 js/i18n.js 的 nav.* 键值一致性（P3-1 漂移防护）
# 背景：nav-boot.js（首帧静态顶栏）与 i18n.js 各存一份 nav.* 文案（SW 侧 background.js
# MENU_STRINGS 为右键菜单域、不镜像 nav 键，不在此检查范围）。两处手工镜像，字典改动
# 只改一侧会导致首帧文字闪变一次——本脚本静态比对键值，漂移即红。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File tests\check-i18n-mirror.ps1 [-ExtensionDir <repo-root>]
# 退出码 0=一致 1=漂移/缺键。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 0   # 兼容 e2e-all 套件参数，不使用
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'
$results = New-Object System.Collections.ArrayList
function Check($name, $cond, $detail) { [void]$results.Add(@{ n = $name; ok = [bool]$cond; d = [string]$detail }); if ($cond) { Write-Host "PASS $name" } else { Write-Host "FAIL $name :: $detail" } }

# nav-boot.js 键 → 字典 nav.* 键 的映射（注释里声明的镜像关系）
$map = [ordered]@{
  'notes'      = 'nav.notes'
  'readlater'  = 'nav.readlater'
  'ai'         = 'nav.ai'
  'login'      = 'nav.login'
  'settings'   = 'nav.settings'
  'loginTitle' = 'nav.loginTitle'
  'themeTitle' = 'nav.themeTitle'
  'langTitle'  = 'nav.langTitle'
  'cloud'      = 'nav.cloudAccount'
}

# 字典已拆分（2026-11-11 A-04）：优先读 js/i18n/zh.js + en.js；未拆分时回退旧布局。
$navboot = Get-Content (Join-Path $ExtensionDir 'js\nav-boot.js') -Raw -Encoding UTF8
$zhPath = Join-Path $ExtensionDir 'js\i18n\zh.js'
$enPath = Join-Path $ExtensionDir 'js\i18n\en.js'
if ((Test-Path $zhPath) -and (Test-Path $enPath)) {
  $i18nZh = Get-Content $zhPath -Raw -Encoding UTF8
  $i18nEn = Get-Content $enPath -Raw -Encoding UTF8
  $lintFiles = @($zhPath, $enPath)
} else {
  $i18n = Get-Content (Join-Path $ExtensionDir 'js\i18n.js') -Raw -Encoding UTF8
  $zhIdx = $i18n.IndexOf('zh: {')
  $enIdx = $i18n.IndexOf('en: {')
  Check 'i18n.js has zh/en sections' ($zhIdx -ge 0 -and $enIdx -gt $zhIdx) "zh=$zhIdx en=$enIdx"
  $zhEnd = if ($enIdx -gt 0) { $enIdx } else { $i18n.Length }
  $i18nZh = $i18n.Substring($zhIdx, $zhEnd - $zhIdx)
  $i18nEn = $i18n.Substring($enIdx)
  $lintFiles = @((Join-Path $ExtensionDir 'js\i18n.js'))
}


# 键值行尾逗号 lint（缺逗号会引发整模块 SyntaxError）
$lintBad = @()
$ln = 0
$lintLines = @(); foreach ($f in $lintFiles) { $lintLines += (Get-Content $f -Encoding UTF8) }
foreach ($line in $lintLines) {
  $ln++
  $s = $line.Trim()
  if ($s.StartsWith("'") -and $s.Contains(':') -and -not $s.StartsWith("'common.on'")) {
    if (-not $s.EndsWith(',')) { $lintBad += ("line " + $ln + ": " + $s.Substring(0, [Math]::Min(60, $s.Length))) }
  }
}
Check 'dict key lines all end with comma' ($lintBad.Count -eq 0) ($lintBad -join ' | ')

# nav-boot.js: STR = lang === 'en' ? { ... } : { ... }
$nbEnIdx = $navboot.IndexOf("? {")
$nbZhIdx = $navboot.IndexOf(": {")
Check 'nav-boot.js has en/zh STR literals' ($nbEnIdx -gt 0 -and $nbZhIdx -gt $nbEnIdx) "en=$nbEnIdx zh=$nbZhIdx"
$nbEn = $navboot.Substring($nbEnIdx, $nbZhIdx - $nbEnIdx)
$nbZh = $navboot.Substring($nbZhIdx)

$q = [char]39  # 单引号（正则里匹配字面量引号）
function Get-I18nValue([string]$section, [string]$key) {
  $pat = $q + [regex]::Escape($key) + $q + '\s*:\s*' + $q + "([^']*)" + $q
  $m = [regex]::Match($section, $pat)
  if ($m.Success) { return $m.Groups[1].Value }
  return $null
}
function Get-NavBootValue([string]$section, [string]$key) {
  $pat = '\b' + [regex]::Escape($key) + '\s*:\s*' + $q + "([^']*)" + $q
  $m = [regex]::Match($section, $pat)
  if ($m.Success) { return $m.Groups[1].Value }
  return $null
}

$langs = @(@('zh', $i18nZh, $nbZh), @('en', $i18nEn, $nbEn))
foreach ($lang in $langs) {
  $L = $lang[0]; $iSec = $lang[1]; $nSec = $lang[2]
  foreach ($k in $map.Keys) {
    $navKey = $map[$k]
    $v1 = Get-I18nValue $iSec $navKey
    $v2 = Get-NavBootValue $nSec $k
    Check ("mirror {0} {1} (nav-boot '{2}')" -f $L, $navKey, $k) (($null -ne $v1) -and ($null -ne $v2) -and ($v1 -eq $v2)) "i18n='$v1' navboot='$v2'"
  }
}

$failed = @($results | Where-Object { -not $_.ok })
Write-Host ("---- i18n-mirror summary: " + ($results.Count - $failed.Count) + "/" + $results.Count + " passed ----")
if ($failed.Count -gt 0) { exit 1 } else { exit 0 }
