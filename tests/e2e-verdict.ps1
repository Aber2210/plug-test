# Pure verdict helpers for tests/e2e-all.ps1 (dot-sourceable; no side effects on import).

function Get-E2ESuiteStats {
  param([string]$Text, [int]$Code, [string]$PassMarker = '')
  if ($null -eq $Text) { $Text = '' }
  $m = [regex]::Match($Text, '(\d+) passed / (\d+) failed')
  if ($m.Success) {
    $p = [int]$m.Groups[1].Value; $f = [int]$m.Groups[2].Value
    return @{ HasSummary = $true; Passed = $p; Failed = $f; Executed = ($p + $f); Code = $Code; NotRun = ($p + $f -eq 0) }
  }
  $m2 = [regex]::Match($Text, '(?i)summary:\s*(\d+)\s*/\s*(\d+)\s+passed')
  if ($m2.Success) {
    $p = [int]$m2.Groups[1].Value; $t = [int]$m2.Groups[2].Value; $f = $t - $p
    return @{ HasSummary = $true; Passed = $p; Failed = $f; Executed = $t; Code = $Code; NotRun = ($t -le 0) }
  }
  if ($PassMarker -and $Text.Contains($PassMarker)) {
    $ok = ($Code -eq 0 -and $Text -notmatch '(?m)^FAIL')
    return @{ HasSummary = $true; Passed = $(if ($ok) { 1 } else { 0 }); Failed = $(if ($ok) { 0 } else { 1 }); Executed = 1; Code = $Code; NotRun = $false }
  }
  return @{ HasSummary = $false; Passed = 0; Failed = 0; Executed = 0; Code = $Code; NotRun = $true }
}

function Get-E2EFailingChecks {
  param([string]$Text)
  $list = @()
  if ($null -eq $Text) { return $list }
  foreach ($line in ($Text -split "`r?`n")) {
    $m = [regex]::Match($line, '^FAIL\s+(.+?)\s*::\s*(.*)$')
    if ($m.Success) { $list += @{ Name = $m.Groups[1].Value; Detail = $m.Groups[2].Value } }
  }
  return $list
}

function Test-E2ESingleRunPassed {
  param([hashtable]$Run, [string]$PassMarker = '', [int]$MinExecuted = 1)
  $s = Get-E2ESuiteStats $Run.Text $Run.Code $PassMarker
  return ($s.HasSummary -and -not $s.NotRun -and $s.Failed -eq 0 -and $s.Executed -ge $MinExecuted -and $Run.Code -eq 0)
}

function Test-E2EIsKnownLimited {
  param([hashtable]$Run, [hashtable]$Rule)
  if ($null -eq $Rule) { return $false }
  $s = Get-E2ESuiteStats $Run.Text $Run.Code ''
  # 严禁早停/缺汇总/0 断言进入 KNOWN-LIMITED：必须完整跑完设计断言数
  if (-not $s.HasSummary -or $s.NotRun -or $Run.Code -eq 0) { return $false }
  if ($Rule.ContainsKey('MinExecuted') -and $s.Executed -lt [int]$Rule.MinExecuted) { return $false }
  if ($s.Failed -lt 1 -or $s.Failed -gt [int]$Rule.MaxFailures) { return $false }
  $fails = @(Get-E2EFailingChecks $Run.Text)
  if ($fails.Count -ne $s.Failed -or $fails.Count -eq 0) { return $false }
  foreach ($f in $fails) {
    if ($Rule.ContainsKey('AllowedNames') -and $Rule.AllowedNames.Count -gt 0 -and ($Rule.AllowedNames -notcontains $f.Name)) { return $false }
    if ($Rule.ContainsKey('DetailPattern') -and $Rule.DetailPattern) {
      if ($f.Detail -notmatch $Rule.DetailPattern) { return $false }
    }
  }
  return $true
}

function Get-E2ESuiteVerdict {
  param(
    [hashtable]$Run1,
    [hashtable]$Run2 = $null,
    [string]$PassMarker = '',
    [hashtable]$KnownLimit = $null,
    [int]$MinExecuted = 1
  )
  $s1 = Get-E2ESuiteStats $Run1.Text $Run1.Code $PassMarker
  if (Test-E2ESingleRunPassed $Run1 $PassMarker $MinExecuted) {
    return @{ Status = 'PASSED'; Reason = 'first run passed'; NotRun = $false; FailedCount = 0; Executed = $s1.Executed }
  }
  # 早停/0 断言/未打印结束汇总：重跑通过也不洗白为 FLAKY，更绝不 KNOWN-LIMITED
  if ($s1.NotRun -or ($MinExecuted -gt 1 -and $s1.Executed -lt $MinExecuted)) {
    return @{ Status = 'FAILED'; Reason = ("not_run on first run (no summary or 0 executed, code=" + $Run1.Code + ")"); NotRun = $true; FailedCount = 0; Executed = $s1.Executed }
  }
  if ($null -ne $Run2) {
    $s2 = Get-E2ESuiteStats $Run2.Text $Run2.Code $PassMarker
    if (Test-E2ESingleRunPassed $Run2 $PassMarker $MinExecuted) {
      return @{ Status = 'FLAKY'; Reason = ("first run failed " + $s1.Failed + " then passed on retry"); NotRun = $false; FailedCount = 0; Executed = $s2.Executed }
    }
    if ($s2.NotRun -or ($MinExecuted -gt 1 -and $s2.Executed -lt $MinExecuted)) {
      return @{ Status = 'FAILED'; Reason = ("not_run on retry run (no summary or 0 executed, code=" + $Run2.Code + ")"); NotRun = $true; FailedCount = $s2.Failed; Executed = $s2.Executed }
    }
    if (Test-E2EIsKnownLimited $Run2 $KnownLimit) {
      return @{ Status = 'KNOWN-LIMITED'; Reason = ("known env limit: " + $s2.Failed + " whitelisted asserts failed"); NotRun = $false; FailedCount = $s2.Failed; Executed = $s2.Executed }
    }
    return @{ Status = 'FAILED'; Reason = ("two runs failed (" + $s1.Failed + ", " + $s2.Failed + ")"); NotRun = $false; FailedCount = $s2.Failed; Executed = $s2.Executed }
  }
  # 只有首跑结果且首跑非早停失败时（未配置重跑的场景）判定
  if (Test-E2EIsKnownLimited $Run1 $KnownLimit) {
    return @{ Status = 'KNOWN-LIMITED'; Reason = 'known env limit on first run'; NotRun = $false; FailedCount = $s1.Failed; Executed = $s1.Executed }
  }
  return @{ Status = 'FAILED'; Reason = ("first run failed (" + $s1.Failed + ")"); NotRun = $false; FailedCount = $s1.Failed; Executed = $s1.Executed }
}
