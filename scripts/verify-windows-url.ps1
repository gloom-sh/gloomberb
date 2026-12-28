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
    [GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "custom", $OldCommand) -or
    [GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "", '"C:\Other\handler.exe" --open "%1"') -or
    [GloomUrlRelay]::IsGloomRegistration("URL:Gloom", "", "$OldCommand extra")) {
  throw "Would replace an unrelated handler"
}
Write-Host "URL relay argument and registration checks passed."

# Start with no research pane. Saved tickers let both links resolve even if
# the market data service is offline. NVDA is saved as NVDA on NASDAQ and the
# link says NVDA:XNAS, the same listing: it has to open the saved row.
function New-LinkProfile {
  $Seed = @'
import { join } from "node:path";
import { AppPersistence } from "./src/data/app-persistence";
import { EXTRACTED_PLUGINS } from "./src/plugins/extracted-plugins";
import { createTestTicker } from "./src/test-support/ticker";
const home = process.env.GLOOMBERB_HOME;
const dataDir = join(home, "data");
const instanceId = "portfolio-list:main";
const layout = {
  dockRoot: { kind: "pane", instanceId },
  instances: [{ instanceId, paneId: "portfolio-list", params: { collectionId: "main" }, binding: { kind: "none" } }],
  floating: [], detached: [],
};
await Bun.write(join(home, "config.json"), JSON.stringify({ dataDir }));
await Bun.write(join(dataDir, "config.json"), JSON.stringify({
  dataDir, onboardingComplete: true, seededPlugins: EXTRACTED_PLUGINS.map(p => p.id),
  layout, layouts: [{ name: "Links", layout, paneState: {}, focusedPaneId: instanceId }], activeLayoutIndex: 0,
}));
const db = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
try {
  for (const symbol of ["AAPL", "NVDA"]) {
    db.tickers.save(symbol, createTestTicker(symbol, symbol, { watchlists: ["watchlist"] }).metadata);
  }
} finally { db.close(); }
'@
  & bun -e $Seed
  if ($LASTEXITCODE -ne 0) { throw "Could not seed the URL check profile" }
}

# The relay acknowledges queued links too. Read the main renderer's live
# panes to prove the link made it through startup and opened the right view.
function Wait-GloomTicker([string]$Symbol, [string]$Tab) {
  $Endpoint = Join-Path $env:GLOOMBERB_HOME "data/remote-control.desktop.json"
  $Deadline = (Get-Date).AddSeconds(90)
  $Last = "no desktop endpoint"
  do {
    if (Test-Path -LiteralPath $Endpoint) {
      try {
        $Server = Get-Content -LiteralPath $Endpoint -Raw | ConvertFrom-Json
        $Reply = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$($Server.port)/rpc" `
          -Headers @{ Authorization = "Bearer $($Server.token)" } -ContentType "application/json" `
          -Body '{"type":"get","resource":"app://panes"}' -TimeoutSec 5 -NoProxy
        if ($Reply.ok) {
          $Pane = $Reply.data | Where-Object { $_.focused } | Select-Object -First 1
          $Last = "$($Pane.paneId) $($Pane.placement) $($Pane.binding.symbol) $($Pane.runtimeState.activeTabId)"
          if ($Pane.paneId -eq "ticker-research" -and $Pane.placement -in @("floating", "docked") -and
              $Pane.binding.kind -eq "fixed" -and $Pane.binding.symbol -ceq $Symbol -and
              (!$Tab -or $Pane.runtimeState.activeTabId -ceq $Tab)) {
            Write-Host "Desktop process $($Server.pid) focused $Last"
            return $Server.pid
          }
        } else { $Last = $Reply.error.message }
      } catch {
        # The endpoint can appear before the renderer accepts requests.
        $Last = $_.Exception.Message
      }
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $Deadline)
  throw "Expected focused research for $Symbol $Tab. Last response: $Last"
}

# A clean Windows runner only. This exercises the installed shell command,
# the bundled relay, the desktop inbox and the Apps & features uninstall.
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne "true") { return }
$env:GLOOMBERB_NO_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
$env:GLOOMBERB_HOME = Join-Path $env:RUNNER_TEMP "gloom-url-profile-$PID"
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

function Install-Gloom {
  $Install = Start-Process $Installer.FullName -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER" -PassThru -Wait
  if ($Install.ExitCode -ne 0) { throw "Installer exited with $($Install.ExitCode)" }
  # Keep the stable channel for Electrobun's installation records, with updates off.
  $Version = Join-Path $App "Resources\version.json"
  $Info = Get-Content $Version -Raw | ConvertFrom-Json
  $Info.baseUrl = ""
  $Info | ConvertTo-Json -Depth 8 | Set-Content $Version -Encoding utf8NoBOM
  New-LinkProfile
}

function Wait-GloomStartup {
  $Deadline = (Get-Date).AddSeconds(90)
  do {
    $Window = Get-Process -Name bun -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -eq (Join-Path $App "bin\bun.exe") -and $_.MainWindowHandle -ne 0
    }
    # Registration runs alongside window creation on the first launch.
    $UninstallEntry = Get-ItemProperty $Entry -ErrorAction SilentlyContinue
    $Registered = $UninstallEntry.UninstallString -like "*uninstall-url.ps1*" -and
      $UninstallEntry.QuietUninstallString -like "*uninstall-url.ps1*"
    $Registering = Get-Process -Name gloom-url -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Relay }
    if ($Window -and $Registered -and !$Registering) { return $Window.Id }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $Deadline)
  throw "Gloom did not open a window and finish registering uninstall commands"
}

function Uninstall-Gloom {
  $Quiet = (Get-ItemProperty $Entry).QuietUninstallString
  if ($Quiet -notmatch '^"([^"]+)" (.*)$') { throw "Invalid uninstall command $Quiet" }
  $Uninstall = Start-Process $Matches[1] -ArgumentList $Matches[2] -PassThru -Wait
  if ($Uninstall.ExitCode -ne 0 -or (Test-Path $App) -or (Test-Path $Entry)) {
    throw "Uninstall should remove the app and its entry"
  }
}

Install-Gloom
if ((Get-Item $Protocol).GetValue("URL Protocol") -cne "" -or
    (Get-Item "$Protocol\shell\open\command").GetValue("") -ne ('"' + $Relay + '" --open "%1"')) {
  throw "Missing or incorrect gloomberb protocol registration"
}

$Cold = Open-GloomLink "gloomberb://ticker/AAPL"
$WindowIds = @(Wait-GloomStartup)
$DesktopId = Wait-GloomTicker "AAPL"
if ($DesktopId -notin $WindowIds) { throw "The focused pane did not come from the installed app" }
$Warm = Open-GloomLink "gloomberb://ticker/NVDA%3AXNAS?tab=financials"
if ($Cold -ne $Warm) { throw "The second link opened a different instance" }
if ((Wait-GloomTicker "NVDA" "financials") -ne $DesktopId) { throw "The desktop process changed between links" }

Uninstall-Gloom
if (Test-Path $Protocol) { throw "Uninstall left Gloom's URL handler behind" }
Write-Host "One Gloom instance opened both requested views and uninstall removed its registration."

# Compare the entire key, including value types and extra values. The test
# starts on a clean runner, so only this fixture needs removing afterwards.
function Get-HandlerHash {
  $File = Join-Path $env:RUNNER_TEMP "gloom-url-$PID.reg"
  & reg.exe export "HKCU\Software\Classes\gloomberb" $File /y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not export the custom URL handler" }
  (Get-FileHash -LiteralPath $File).Hash
}

$env:GLOOMBERB_HOME = Join-Path $env:RUNNER_TEMP "gloom-custom-handler-$PID"
try {
  New-Item -Path "$Protocol\shell\open\command" -Force | Out-Null
  Set-Item -Path $Protocol -Value "URL:Custom handler"
  New-ItemProperty -Path $Protocol -Name "URL Protocol" -PropertyType String -Value "custom" | Out-Null
  Set-Item -Path "$Protocol\shell\open\command" -Value '"C:\Other App\handler.exe" "%1"'
  $Original = Get-HandlerHash

  Install-Gloom
  if ((Get-HandlerHash) -ne $Original) { throw "Setup changed the custom URL handler" }
  # Launch directly. The protocol belongs to the other app.
  Start-Process -FilePath (Join-Path $App "bin\launcher.exe") -WorkingDirectory (Join-Path $App "bin")
  Wait-GloomStartup | Out-Null
  if ((Get-HandlerHash) -ne $Original) { throw "Gloom startup changed the custom URL handler" }
  Uninstall-Gloom
  if ((Get-HandlerHash) -ne $Original) { throw "Uninstall changed the custom URL handler" }
  Write-Host "The custom URL handler survived install, startup and uninstall unchanged."
} finally {
  Remove-Item -LiteralPath $Protocol -Recurse -Force -ErrorAction SilentlyContinue
}
