param([switch]$Quiet)
$ErrorActionPreference = "Stop"

# Run outside the app so Electrobun can remove it. Its interactive prompt
# also exits successfully on Cancel, leaving the app in place.
$App = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path (Split-Path -Parent $App) "uninstall.exe"
$Relay = Join-Path $App "bin\gloom-url.exe"
Set-Location -LiteralPath $env:TEMP
[Environment]::CurrentDirectory = $env:TEMP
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
