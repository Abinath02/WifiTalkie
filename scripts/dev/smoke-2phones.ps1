<#
.SYNOPSIS
  Two-phone smoke test over adb (ADR-039): relaunch both apps, go online, push-to-talk both
  ways, send a chat message A -> B. Exits 1 if any check fails.
.EXAMPLE
  ./scripts/dev/smoke-2phones.ps1 -A <serialA> -B <serialB>
#>
param(
  [Parameter(Mandatory = $true)][string]$A,
  [Parameter(Mandatory = $true)][string]$B,
  [string]$Package = 'com.abinath.wifitalkie',
  [int]$LaunchWaitSec = 12,
  [int]$OnlineWaitSec = 20,
  [switch]$Metro
)
# adb writes progress to stderr; Windows PowerShell would turn that into errors.
$ErrorActionPreference = 'Continue'
$failures = 0

function Get-Ui([string]$dev) {
  adb -s $dev shell uiautomator dump /sdcard/wt_smoke.xml | Out-Null
  return ((adb -s $dev shell cat /sdcard/wt_smoke.xml) -join '')
}

function Find-Center([string]$xml, [string]$pattern) {
  $m = [regex]::Match($xml, "<node[^>]*$pattern[^>]*bounds=`"\[(\d+),(\d+)\]\[(\d+),(\d+)\]`"")
  if (-not $m.Success) { return $null }
  $x = [int](([int]$m.Groups[1].Value + [int]$m.Groups[3].Value) / 2)
  $y = [int](([int]$m.Groups[2].Value + [int]$m.Groups[4].Value) / 2)
  return @($x, $y)
}

function Tap-Id([string]$dev, [string]$id) {
  $c = Find-Center (Get-Ui $dev) "resource-id=`"$id`""
  if ($null -eq $c) { return $false }
  adb -s $dev shell input tap $c[0] $c[1]
  return $true
}

function Tap-Text([string]$dev, [string]$text) {
  $c = Find-Center (Get-Ui $dev) "text=`"$([regex]::Escape($text))`""
  if ($null -eq $c) { return $false }
  adb -s $dev shell input tap $c[0] $c[1]
  return $true
}

function Tap-Tab([string]$dev, [string]$name) {
  # Bottom-tab buttons expose their label in content-desc (e.g. ", Chat").
  $c = Find-Center (Get-Ui $dev) ('content-desc="[^"]*\b' + $name + '"')
  if ($null -eq $c) { return $false }
  adb -s $dev shell input tap $c[0] $c[1]
  return $true
}

function Check([string]$name, [bool]$ok, [string]$detail = '') {
  $tag = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Host "[$tag] $name $detail"
  if (-not $ok) { $script:failures += 1 }
}

function Talk([string]$talker, [string]$listener) {
  $null = Tap-Tab $talker 'Channels'
  Start-Sleep 1
  $c = Find-Center (Get-Ui $talker) 'resource-id="talk-ptt-btn"'
  if ($null -eq $c) { Check "PTT $talker" $false 'talk button not found'; return }
  adb -s $listener logcat -c
  adb -s $talker shell input swipe $c[0] $c[1] $c[0] $c[1] 2500
  Start-Sleep 4
  $line = adb -s $listener logcat -d -s WtAudio:I | Select-String 'rx burst end' | Select-Object -Last 1
  $played = if ($line) { [int]([regex]::Match($line.Line, 'played=(\d+)').Groups[1].Value) } else { 0 }
  $received = if ($line) { [int]([regex]::Match($line.Line, 'rcv=(\d+)').Groups[1].Value) } else { 0 }
  # "Skip silence" (ADR-047, on by default) stops sending after 0.4 s without speech, so a hold
  # in a quiet room sends ~20 frames. The player may drop some of them to catch up (trim=), so
  # 15 must arrive and 10 be played.
  Check "PTT $talker -> $listener" ($received -ge 15 -and $played -ge 10) "received=$received played=$played"
}

foreach ($d in @($A, $B)) {
  if ($Metro) { adb -s $d reverse tcp:8081 tcp:8081 | Out-Null }
  adb -s $d shell am force-stop $Package
  adb -s $d shell am start -n "$Package/.MainActivity" | Out-Null
}
Start-Sleep $LaunchWaitSec
foreach ($d in @($A, $B)) {
  $null = Tap-Tab $d 'Channels'
  Start-Sleep 1
  Check "go online $d" (Tap-Id $d 'talk-go-online-btn')
}
Start-Sleep $OnlineWaitSec

Talk $A $B
Talk $B $A

$msg = "smoke$(Get-Date -Format HHmmss)"
$null = Tap-Tab $A 'Chat'
$null = Tap-Tab $B 'Chat'
Start-Sleep 1
if (Tap-Id $A 'chat-input') {
  adb -s $A shell input text $msg
  adb -s $A shell input keyevent 4  # hide the keyboard
  Start-Sleep 1
  $null = Tap-Id $A 'chat-send-btn'
  $seen = $false
  for ($i = 0; $i -lt 10 -and -not $seen; $i++) {
    Start-Sleep 1
    $seen = (Get-Ui $B).Contains("text=`"$msg`"")
  }
  Check 'chat A -> B' $seen $msg
} else {
  Check 'chat A -> B' $false 'chat input not found'
}

if ($failures -gt 0) { Write-Host "$failures check(s) failed"; exit 1 }
Write-Host 'All smoke checks passed'