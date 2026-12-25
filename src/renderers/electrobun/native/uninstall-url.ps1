param([switch]$Quiet)
$ErrorActionPreference = "Stop"

# Run outside the app so Electrobun can remove it. Its interactive prompt
# also exits successfully on Cancel, leaving the app in place.
$App = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path (Split-Path -Parent $App) "uninstall.exe"
$Relay = Join-Path $App "bin\gloom-url.exe"
Set-Location -LiteralPath $env:TEMP
[Environment]::CurrentDirectory = $env:TEMP

# Quits a running app the way its window's close button does, and returns once
# the launcher and Chromium's helpers have ended. Electrobun's uninstaller
# ends them by force, and on Windows on Arm a process ended that way sometimes
# stays behind for minutes or longer: a thread of it waits in the kernel,
# Windows refuses to stop it again, and the files it runs from stay locked.
# The uninstall then removed the shortcuts and failed on the app. One that
# does not quit in time is left to Electrobun's uninstaller.
function Close-App {
  param([string]$Folder, [int]$Seconds = 60)

  $Deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $Deadline) {
    $Running = @(Get-Process | Where-Object {
      try { $_.Path -and $_.Path.StartsWith("$Folder\", [StringComparison]::OrdinalIgnoreCase) } catch { $false }
    })
    if (-not ($Running | Where-Object { $_.ProcessName -in @("launcher", "bun Helper") })) { return }
    foreach ($Process in $Running) {
      if ($Process.MainWindowHandle -ne [IntPtr]::Zero) { $null = $Process.CloseMainWindow() }
    }
    Start-Sleep -Milliseconds 500
  }
}
# An update that goes in as the app quits would put the app back
# (windows-update-swap.cs). With this mutex, or without its record, none begins;
# one at work is done in a moment.
$Setup = New-Object System.Threading.Mutex($false, "GloomSetup")
Remove-Item -LiteralPath (Join-Path (Split-Path -Parent $App) "self-extraction\gloom-update.json") -Force -ErrorAction SilentlyContinue
$Swap = $null
$SwapBy = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $SwapBy -and [System.Threading.Mutex]::TryOpenExisting("GloomUpdateSwap", [ref]$Swap)) {
  $Swap.Dispose()
  Start-Sleep -Milliseconds 250
}
Close-App $App

$Arguments = @("--uninstall")
if ($Quiet) { $Arguments += "--quiet" }
$Process = Start-Process -FilePath $Manager -ArgumentList $Arguments -WorkingDirectory $env:TEMP -PassThru -Wait
if ($Process.ExitCode -ne 0) { exit $Process.ExitCode }

$Protocol = "HKCU:\Software\Classes\gloomberb"
$Scheme = Get-Item -LiteralPath $Protocol -ErrorAction SilentlyContinue
$Command = Get-Item -LiteralPath "$Protocol\shell\open\command" -ErrorAction SilentlyContinue
if (!(Test-Path -LiteralPath $Relay) -and $Scheme -and $Command -and
    $Scheme.GetValue("") -ceq "URL:Gloom" -and $Scheme.GetValue("URL Protocol") -ceq "" -and
    $Command.GetValue("") -eq ('"' + $Relay + '" --open "%1"')) {
  Remove-Item -LiteralPath $Protocol -Recurse -Force
}
