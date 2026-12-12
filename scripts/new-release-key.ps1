<#
.SYNOPSIS
  Creates the WifiTalkie release (upload) key OUTSIDE the repo and prints the Gradle
  properties to add to your user gradle.properties (ADR-039). Run it yourself: keytool asks
  for the passwords. Never commit the .jks file or the passwords.
#>
param(
  [string]$KeyDir = "$env:USERPROFILE\.wifitalkie",
  [string]$Alias = 'wifitalkie-upload'
)
$ErrorActionPreference = 'Stop'
$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'
if (-not (Test-Path $keytool)) { $keytool = 'keytool' }
New-Item -ItemType Directory -Force $KeyDir | Out-Null
$store = Join-Path $KeyDir 'wifitalkie-release.jks'
if (Test-Path $store) { throw "Key already exists: $store (keep it; losing it means users must reinstall)" }
& $keytool -genkeypair -v -storetype JKS -keystore $store -alias $Alias -keyalg RSA -keysize 2048 -validity 10000
if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
$props = Join-Path $env:USERPROFILE '.gradle\gradle.properties'
Write-Host ''
Write-Host "Key created: $store  (back it up somewhere safe)"
Write-Host "Add these lines to $props (type your passwords in place of the <...>):"
Write-Host "WT_UPLOAD_STORE_FILE=$($store.Replace('\','/'))"
Write-Host 'WT_UPLOAD_STORE_PASSWORD=<store password>'
Write-Host "WT_UPLOAD_KEY_ALIAS=$Alias"
Write-Host 'WT_UPLOAD_KEY_PASSWORD=<key password>'