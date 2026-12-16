$ErrorActionPreference = "Stop"

# The same argument parser can be tested locally with pwsh on any platform.
Add-Type -Path (Join-Path $PSScriptRoot "../src/renderers/electrobun/native/windows-url-relay.cs")
foreach ($Url in @("gloomberb://", "GLOOMBERB://ticker/NVDA%3AXNAS?tab=financials", "gloomberb:fn/DES")) {
  if (![GloomUrlRelay]::IsLink(@("--open", $Url))) { throw "Rejected $Url" }
}
foreach ($Url in @("", "https://gloom.sh", "gloomberb://[bad", "--register", "gloomberb://ticker/AAPL`nextra")) {
  if ([GloomUrlRelay]::IsLink(@("--open", $Url))) { throw "Accepted an invalid URL" }
}
if ([GloomUrlRelay]::IsLink(@("--open")) -or [GloomUrlRelay]::IsLink(@("--open", "gloomberb://", "--register"))) {
  throw "Expected exactly one URL"
}
$OldCommand = '"C:\Old install\Gloom\bin\gloom-url.exe" --open "%1"'
if (![GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "", $OldCommand)) { throw "Missed a previous Gloom install" }
if ([GloomUrlRelay]::IsGloomRegistration("URL:Other", "", $OldCommand) -or
    [GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "", '"C:\Other\handler.exe" --open "%1"') -or
    [GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "", "$OldCommand extra")) {
  throw "Would replace an unrelated handler"
}
Write-Host "URL relay argument and registration checks passed."

# A clean Windows runner only. This exercises the installed shell command,
# the bundled relay, the desktop inbox and the Apps & features uninstall.
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne "true") { return }
$env:GLOOMBERB_NO_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
$env:GLOOMBERB_HOME = Join-Path $env:RUNNER_TEMP "gloom-url-profile"
$App = Join-Path $env:LOCALAPPDATA "com.vincelwt.gloomberb\stable\app"
$Relay = Join-Path $App "bin\gloom-url.exe"
$Protocol = "HKCU:\Software\Classes\gloomberb"
$Entry = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.vincelwt.gloomberb.stable"
foreach ($Path in @($App, $Protocol, $Entry)) {
  if (Test-Path -LiteralPath $Path) { throw "An install already exists at $Path" }
}

function Open-GloomLink([string]$Url) {
  # The relay exits successfully only after the inbox acknowledges receipt.
  $Start = [Diagnostics.ProcessStartInfo]::new($Url)
  $Start.UseShellExecute = $true
  $Process = [Diagnostics.Process]::Start($Start)
  if (!$Process -or !$Process.WaitForExit(90000) -or $Process.ExitCode -ne 0) {
    throw "The installed URL command failed to deliver $Url"
  }
  $Launchers = @(Get-Process -Name launcher -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $App "bin\launcher.exe") })
  if ($Launchers.Count -ne 1) { throw "Expected one launcher, found $($Launchers.Count)" }
  return $Launchers[0].Id
}

$Installer = Get-Item "$PSScriptRoot\..\artifacts\stable-win-x64-GloomSetup.exe"
$Install = Start-Process $Installer.FullName -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER" -PassThru -Wait
if ($Install.ExitCode -ne 0) { throw "Installer exited with $($Install.ExitCode)" }
if ((Get-Item $Protocol).GetValue("URL Protocol") -cne "" -or
    (Get-Item "$Protocol\shell\open\command").GetValue("") -ne ('"' + $Relay + '" --open "%1"')) {
  throw "Missing or incorrect gloomberb protocol registration"
}

# Keep the stable channel for Electrobun's installation records, with updates off.
$Version = Join-Path $App "Resources\version.json"
$Info = Get-Content $Version -Raw | ConvertFrom-Json
$Info.baseUrl = ""
$Info | ConvertTo-Json -Depth 8 | Set-Content $Version -Encoding utf8NoBOM
$Cold = Open-GloomLink "gloomberb://ticker/AAPL"
$Deadline = (Get-Date).AddSeconds(90)
do {
  $Window = Get-Process -Name bun -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -eq (Join-Path $App "bin\bun.exe") -and $_.MainWindowHandle -ne 0
  }
  # Registration runs alongside window creation on the first launch.
  $UninstallEntry = Get-ItemProperty $Entry -ErrorAction SilentlyContinue
  $Registered = $UninstallEntry.UninstallString -like "*uninstall-url.ps1*" -and
    $UninstallEntry.QuietUninstallString -like "*uninstall-url.ps1*"
  if ($Window -and $Registered) { break }
  Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $Deadline)
if (!$Window) { throw "The link did not open a window" }
if (!$Registered) { throw "Missing URL cleanup on uninstall" }
$Warm = Open-GloomLink "gloomberb://ticker/NVDA%3AXNAS?tab=financials"
if ($Cold -ne $Warm) { throw "The second link opened a different instance" }

$Quiet = $UninstallEntry.QuietUninstallString
if ($Quiet -notmatch '^"([^"]+)" (.*)$') { throw "Invalid uninstall command $Quiet" }
$Uninstall = Start-Process $Matches[1] -ArgumentList $Matches[2] -PassThru -Wait
if ($Uninstall.ExitCode -ne 0 -or (Test-Path $Protocol) -or (Test-Path $App) -or (Test-Path $Entry)) {
  throw "Uninstall should remove the app, its entry and the URL handler"
}
Write-Host "Both links reached one Gloom instance and uninstall removed its registration."
