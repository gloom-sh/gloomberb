# Opens the installed app on a PC without WebView2, which draws its windows:
# it has to offer to install it, and open its window once that is done. What
# would go wrong is quiet: Electrobun opens a window that stays empty. Takes
# WebView2 off this machine, so it runs after everything else that opens the
# app. Leaves pictures and without-webview2.md in $Out.
param(
  [Parameter(Mandatory = $true)][string]$Folder,
  [string]$Out = "without-webview2"
)

$ErrorActionPreference = "Stop"
$env:GLOOMBERB_NO_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
$Out = (New-Item -ItemType Directory -Force -Path $Out).FullName
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Native -Name Windows -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string className, string title);
[DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
'@
$Client = "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

function Get-WebView2 {
  foreach ($Key in @("HKLM:\SOFTWARE\WOW6432Node\$Client", "HKCU:\Software\$Client")) {
    $Version = (Get-ItemProperty -LiteralPath $Key -Name pv -ErrorAction SilentlyContinue).pv
    if ($Version -and $Version -ne "0.0.0.0") { return $Version }
  }
}

function Save-Picture([string]$Name) {
  $Screen = [Windows.Forms.SystemInformation]::VirtualScreen
  $Picture = [Drawing.Bitmap]::new($Screen.Width, $Screen.Height)
  $Canvas = [Drawing.Graphics]::FromImage($Picture)
  $Canvas.CopyFromScreen($Screen.Location, [Drawing.Point]::Empty, $Screen.Size)
  $Picture.Save((Join-Path $Out "$Name.png"))
  $Canvas.Dispose(); $Picture.Dispose()
}

function Wait-For([int]$Seconds, [string]$What, [scriptblock]$Condition) {
  $Watch = [Diagnostics.Stopwatch]::StartNew()
  while (-not (& $Condition)) {
    if ($Watch.Elapsed.TotalSeconds -gt $Seconds) { Save-Picture "failed"; throw "No $What after $Seconds s" }
    Start-Sleep -Milliseconds 500
  }
  $Line = "- {0}: {1:N1} s" -f $What, $Watch.Elapsed.TotalSeconds
  Write-Host $Line
  Add-Content -LiteralPath (Join-Path $Out "without-webview2.md") -Value $Line
}

Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$Folder\") } | Stop-Process -Force
$Before = Get-WebView2
$Setup = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application\*\Installer\setup.exe" | Select-Object -First 1
if ($Setup) { Start-Process $Setup.FullName -Wait -ArgumentList "--uninstall --msedgewebview --system-level --force-uninstall" }
if (Get-WebView2) { throw "WebView2 $Before is still here after its uninstall" }
Write-Host "Took WebView2 $Before off this machine"

# The page itself answers this, so a window that stays empty does not pass.
function Test-Page {
  $Endpoint = Get-ChildItem -LiteralPath $env:GLOOMBERB_HOME -Recurse -Filter "remote-control.desktop.json" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $Endpoint) { return $false }
  try {
    $Info = Get-Content -LiteralPath $Endpoint.FullName -Raw | ConvertFrom-Json
    $Read = @{ type = "get"; resource = "app://panes" } | ConvertTo-Json -Compress
    [bool](Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$($Info.port)/rpc" -Headers @{ Authorization = "Bearer $($Info.token)" } -ContentType "application/json" -Body $Read -TimeoutSec 5 -SkipHttpErrorCheck).ok
  } catch { $false }
}

$env:GLOOMBERB_HOME = (New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "without-webview2-home")).FullName
Start-Process (Join-Path $Folder "bin\launcher.exe") -WorkingDirectory (Join-Path $Folder "bin")
$script:Dialog = [IntPtr]::Zero
Wait-For 60 "the offer to install WebView2" { ($script:Dialog = [Native.Windows]::FindWindowW("#32770", "Gloom")) -ne [IntPtr]::Zero }
Start-Sleep -Seconds 1
Save-Picture "offer"
# TDM_CLICK_BUTTON on the first button, Install: Electrobun numbers them from 1000.
[Native.Windows]::PostMessageW($script:Dialog, 0x0466, [IntPtr]1000, [IntPtr]0) | Out-Null
foreach ($Seconds in 5, 20) { Start-Sleep -Seconds ($Seconds -eq 5 ? 5 : 15); Save-Picture "installing-$Seconds-s" }
Wait-For 300 "WebView2 installed" { Get-WebView2 }
Save-Picture "installed"
Wait-For 90 "the app's page answers" { Test-Page }
Start-Sleep -Seconds 3
Save-Picture "open"
