# Moox 静态校验：仓库卫生——Windows 保留名文件 / 常见垃圾文件 / PS1 编码与 $failed 计数守卫
# 退出码 0=干净 1=发现违禁项。
param(
  [string]$ExtensionDir = '',
  [int]$Port = 0
)
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $ExtensionDir) { $ExtensionDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ErrorActionPreference = 'Stop'

$reserved = @('CON','PRN','AUX','NUL','COM1','COM2','COM3','COM4','COM5','COM6','COM7','COM8','COM9',
              'LPT1','LPT2','LPT3','LPT4','LPT5','LPT6','LPT7','LPT8','LPT9')
$junkNames = @('.DS_Store','Thumbs.db','desktop.ini','~$')

$bad = New-Object System.Collections.ArrayList
# 前置剪枝目录遍历：跳过目录直接不进入递归（不再先全量 Get-ChildItem -Recurse 再 Where-Object 过滤），
# 避免扫 artifacts/.git/node_modules 数万文件导致单套件 12 分钟；.s-work 为本地 gitignored 测试暂存目录同样不进入。
$skipDirNames = @('artifacts','node_modules','.git','.chromium-e2e','.e2e-tools','backups','.s-work')
$stack = New-Object System.Collections.Stack
$stack.Push($ExtensionDir)
while ($stack.Count -gt 0) {
  $curDir = $stack.Pop()
  foreach ($item in (Get-ChildItem -LiteralPath $curDir -Force -ErrorAction SilentlyContinue)) {
    if ($item.PSIsContainer) {
      if ($skipDirNames -contains $item.Name) { continue }
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      $stack.Push($item.FullName)
      continue
    }
    $base = $item.BaseName
    foreach ($r in $reserved) {
      if ($item.Name -ieq $r -or $base -ieq $r) { [void]$bad.Add($item.FullName + '（Windows 保留名）'); break }
    }
    if ($junkNames -contains $item.Name) { [void]$bad.Add($item.FullName + '（垃圾文件）') }
    if ($item.Name -like '*.tmp' -or $item.Name -like '*.bak' -or $item.Name -like '*~') {
      [void]$bad.Add($item.FullName + '（临时/备份文件）')
    }
  }
}

# Chrome 扩展加载硬约束：根目录非 _locales/_metadata 的 _ 项禁止存在
$rootUnder = Get-ChildItem -LiteralPath $ExtensionDir -Force |
  Where-Object { $_.Name -like '_*' -and $_.Name -notin @('_locales', '_metadata') }
if ($rootUnder) {
  $bad += ($rootUnder | ForEach-Object { $_.FullName + '（根目录 _ 开头，Chrome 禁止加载）' })
}

# P-115 / ADJ-11 静态规则：tests/*.ps1 含非 ASCII 必须有单个 UTF-8 BOM；禁止裸 $failed = $results | Where-Object；禁止硬编码主仓盘符默认参数
# 拼接正则避免 hygiene 自匹配自身脚本源码
$bareFailedRe = '\$failed\s*=\s*(?!@\()[^\r\n|]*' + 'Where-Object'
$hardcodedRootRe = "'D:" + '[\\/]+Agent'
$testDir = Join-Path $ExtensionDir 'tests'
Get-ChildItem -LiteralPath $testDir -Filter '*.ps1' -File | ForEach-Object {
  $bytes = [System.IO.File]::ReadAllBytes($_.FullName)
  $text = [System.IO.File]::ReadAllText($_.FullName)
  $nonAscii = ($bytes | Where-Object { $_ -gt 127 } | Select-Object -First 1) -ne $null
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $doubleBom = ($bytes.Length -ge 6 -and $bytes[3] -eq 0xEF -and $bytes[4] -eq 0xBB -and $bytes[5] -eq 0xBF)
  if ($nonAscii -and -not $hasBom) { [void]$bad.Add($_.FullName + '（含非 ASCII 但缺 UTF-8 BOM，PS 5.1 会读乱中文）') }
  if ($hasBom -and $doubleBom) { [void]$bad.Add($_.FullName + '（重复 UTF-8 BOM）') }
  if ([regex]::IsMatch($text, $bareFailedRe)) { [void]$bad.Add($_.FullName + '（$failed 未用 @() 包裹 Where-Object，单失败时 Hashtable.Count 失真）') }
  foreach ($line in ($text -split "`r?`n")) {
    if ($line.TrimStart().StartsWith('#')) { continue }
    if ([regex]::IsMatch($line, $hardcodedRootRe)) { [void]$bad.Add($_.FullName + '（存在硬编码主仓绝对路径）'); break }
  }
}

if ($bad.Count) {
  Write-Host "FAIL repo hygiene: 发现违禁/垃圾文件或测试脚本门禁违例"
  $bad | ForEach-Object { Write-Host ("  - " + $_) }
  exit 1
} else {
  Write-Host "PASS repo hygiene: 无保留名/垃圾文件"
  exit 0
}
