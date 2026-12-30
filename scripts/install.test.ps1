# Runs install.ps1 as `irm https://gloom.sh/install.ps1 | iex` does, into fresh folders, on the
# latest release's real Windows binary served as gloom-windows-x64.exe.gz beside a checksum file this
# test writes (read under its older name, gloomberb-windows-x64.exe.gz, which every release carries):
# - with its checksum, gloom.exe lands and runs, twice over, and its folder is on the user's PATH once;
# - a checksum file that cannot be read, or that does not match, stops the install, nothing installed.
# The user's PATH is put back afterwards.
$ErrorActionPreference = 'Stop'
$env:GLOOMBERB_NO_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Assert-Condition {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw $Message }
}

$Asset = 'gloom-windows-x64.exe.gz'
$Url = "https://github.com/gloom-sh/gloomberb/releases/download/v0.21.10/$Asset"
$Work = Join-Path ([IO.Path]::GetTempPath()) ("gloom-install-test-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Work | Out-Null
$Archive = Join-Path $Work $Asset
Microsoft.PowerShell.Utility\Invoke-WebRequest -Uri "https://github.com/gloom-sh/gloomberb/releases/latest/download/gloomberb-windows-x64.exe.gz" -OutFile $Archive -UseBasicParsing
$Hash = (Get-FileHash -Path $Archive -Algorithm SHA256).Hash.ToLowerInvariant()

# What each URL the installer asks for answers: a file, or, when it is not listed, a 404. Defined
# here, this is the Invoke-WebRequest install.ps1 calls.
$Served = @{}
function Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing)
  if (-not $Served.ContainsKey($Uri)) { throw "The remote server returned an error: (404) Not Found." }
  Copy-Item -Path $Served[$Uri] -Destination $OutFile
}

# Serves the asset, and $Checksum as its checksum file unless it is empty.
function Set-Release {
  param([AllowNull()][string]$Checksum)
  $Served.Clear()
  $Served[$Url] = $Archive
  if ($Checksum) {
    $File = Join-Path $Work ("checksum-" + [Guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($File, $Checksum)
    $Served["$Url.sha256"] = $File
  }
}

# Exercise the real HttpClient reader, including the wait after the headers.
function Test-ArchiveProgress {
  param([string]$Script, [switch]$StallMirror)
  $Listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $Server = [PowerShell]::Create()
  $Listener.Start()
  try {
    $Origin = "http://127.0.0.1:$($Listener.LocalEndpoint.Port)"
    $Url = "$Origin/download/v0.21.10/$Asset"
    $Redirect = "$Url.sha256"
    Set-Release "$Hash  $Asset`n"
    $Source = if ($StallMirror) { 'github' } else { 'mirror' }
    $env:GLOOM_INSTALL_DIR = Join-Path $Work "slow-$Source"
    $TempRoot = Join-Path $Work "temp-$Source"
    New-Item -ItemType Directory -Path $TempRoot | Out-Null
    $Script = $Script.Replace('https://github.com/$Repo/releases', $Origin).Replace('https://downloads.gloom.sh', "$Origin/mirror")
    $Script = $Script.Replace('[IO.Path]::GetTempPath()', '$TempRoot').Replace('$IdleTimeoutMs = 10000', '$IdleTimeoutMs = 3000')

    # When stalling the mirror, keep it open until the retry arrives. Bound the
    # server wait too, so an unbounded read fails the test without hanging CI.
    $null = $Server.AddScript({
      param($Listener, $File, $StallMirror)
      $ErrorActionPreference = 'Stop'
      $Clients = @()
      try {
        $Last = if ($StallMirror) { 3 } else { 2 }
        foreach ($Attempt in 1..$Last) {
          $Accept = $Listener.AcceptTcpClientAsync()
          if (-not $Accept.Wait(7000)) { throw "Timed out waiting for request $Attempt" }
          $Client = $Accept.Result
          $Clients += $Client
          $Client.ReceiveTimeout = 5000
          $Stream = $Client.GetStream()
          $Reader = [IO.StreamReader]::new($Stream)
          $Reader.ReadLine()
          while ($Reader.ReadLine()) {}
          $Header = if ($Attempt -eq 1) {
            "503 Unavailable`r`nContent-Length: 0"
          } else {
            "200 OK`r`nContent-Length: $((Get-Item $File).Length)"
          }
          $Bytes = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $Header`r`nConnection: close`r`n`r`n")
          $Stream.Write($Bytes, 0, $Bytes.Length)
          if ($Attempt -eq 1) { continue }
          if ($Attempt -ne $Last) { $Stream.WriteByte(1); continue }

          # Send one byte every two seconds for twice the three-second idle window.
          $InputFile = [IO.File]::OpenRead($File)
          try {
            foreach ($Byte in 1..3) {
              $Stream.WriteByte($InputFile.ReadByte())
              Start-Sleep -Seconds 2
            }
            $InputFile.CopyTo($Stream)
          } finally { $InputFile.Dispose() }
        }
      } finally {
        foreach ($Client in $Clients) { $Client.Close() }
      }
    }).AddArgument($Listener).AddArgument($Archive).AddArgument($StallMirror.IsPresent)
    $Serving = $Server.BeginInvoke()
    Invoke-Expression $Script
    $Requests = $Server.EndInvoke($Serving)
    $Pinned = "GET /download/v0.21.10/$Asset HTTP/1.1"
    $Mirror = "GET /mirror/v0.21.10/$Asset HTTP/1.1"
    $Expected = if ($StallMirror) { "$Pinned,$Mirror,$Pinned" } else { "$Pinned,$Mirror" }
    Assert-Condition (($Requests -join ',') -ceq $Expected) "Unexpected requests: $Requests"
    Assert-Condition (Test-Path (Join-Path $env:GLOOM_INSTALL_DIR 'gloom.exe')) "Slow $Source download failed"
    Assert-Condition (@(Get-ChildItem -Force $TempRoot).Count -eq 0) 'Retry left temporary files'
  } finally {
    $Listener.Stop()
    $Server.Dispose()
  }
}

$Environment = (Get-Item -Path 'HKCU:').OpenSubKey('Environment', $true)
$HadPath = $Environment.GetValueNames() -contains 'Path'
$OriginalPath = if ($HadPath) { $Environment.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { $null }
$OriginalKind = if ($HadPath) { $Environment.GetValueKind('Path') } else { $null }
try {
  $Script = Get-Content -Raw -Path (Join-Path $PSScriptRoot 'install.ps1')

  # Keep the real archive reader for slow and stalled responses before stubbing it
  # for the remaining cases.
  $Script = $Script.Replace('$Location = Get-ReleaseLocation', '$Location = $Redirect')
  Test-ArchiveProgress $Script
  Test-ArchiveProgress $Script -StallMirror
  $Script = $Script.Replace('(Get-Archive ', '(Get-TestArchive ')
  function Get-TestArchive {
    param($Source, [switch]$AllowSlow)
    if ($Case -eq 'retry' -and $Source -eq $Url -and -not $AllowSlow) { return $false }
    if (-not $Served.ContainsKey($Source)) { return $false }
    Copy-Item -Path $Served[$Source] -Destination $Archive
    return $true
  }
  $Redirect = "https://example.org/download/v0.21.10/$Asset.sha256"
  $Failure = $null
  $env:GLOOM_INSTALL_DIR = Join-Path $Work 'redirect'
  try { Invoke-Expression $Script } catch { $Failure = $_.Exception.Message }
  Assert-Condition ($Failure -match 'Could not resolve') "Unexpected redirect accepted: $Failure"
  $Redirect = "$Url.sha256"

  # A checksum that cannot be read, or that does not match, installs nothing.
  $Refusals = @(
    @{ Name = 'missing'; Checksum = $null; Message = 'Could not read the SHA-256 checksum' },
    @{ Name = 'mismatched'; Checksum = ('0' * 64) + "  $Asset`n"; Message = 'SHA-256 mismatch' }
  )
  foreach ($Case in $Refusals) {
    $Dir = Join-Path $Work $Case.Name
    $env:GLOOM_INSTALL_DIR = $Dir
    Set-Release $Case.Checksum
    $Failure = $null
    try { Invoke-Expression $Script } catch { $Failure = $_.Exception.Message }
    Assert-Condition ($null -ne $Failure -and $Failure.Contains($Case.Message)) "A $($Case.Name) checksum should stop with '$($Case.Message)', got: $Failure"
    Assert-Condition ($Failure.Contains('Nothing was installed.')) "A $($Case.Name) checksum should say nothing was installed: $Failure"
    Assert-Condition (-not (Test-Path (Join-Path $Dir 'gloom.exe'))) "A $($Case.Name) checksum installed gloom.exe"
    Write-Host "Refused a $($Case.Name) checksum: $Failure"
  }

  $MirrorUrl = "https://downloads.gloom.sh/v0.21.10/$Asset"
  foreach ($Case in @('fallback', 'retry', 'corrupt', 'absent')) {
    $Dir = Join-Path $Work $Case
    $env:GLOOM_INSTALL_DIR = $Dir
    $Served.Clear()
    if ($Case -eq 'retry') {
      # Only the unthrottled GitHub retry succeeds after the mirror 404.
      $Served[$Url] = $Archive
    } else {
      $Served[$MirrorUrl] = $Archive
    }
    $File = Join-Path $Work 'github.sha256'
    $Digest = if ($Case -eq 'corrupt') { '0' * 64 } else { $Hash }
    [IO.File]::WriteAllText($File, "$Digest  $Asset`n")
    if ($Case -ne 'absent') { $Served["$Url.sha256"] = $File }
    $Failure = $null
    try { Invoke-Expression $Script } catch { $Failure = $_.Exception.Message }
    $Installed = Test-Path (Join-Path $Dir 'gloom.exe')
    if ($Case -in @('fallback', 'retry')) {
      Assert-Condition ($Installed -and -not $Failure) "Mirror retry failed: $Failure"
    } else {
      Assert-Condition (-not $Installed -and $Failure -match 'SHA-256') "Expected $Case checksum rejection: $Failure"
    }
  }

  $Dir = Join-Path $Work 'verified'
  $env:GLOOM_INSTALL_DIR = $Dir
  Set-Release "$Hash  $Asset`n"
  Invoke-Expression $Script
  # Run again over the first install: the binary is replaced, and the PATH entry is not added twice.
  Invoke-Expression $Script

  $Exe = Join-Path $Dir 'gloom.exe'
  Assert-Condition (Test-Path $Exe) "install.ps1 did not install $Exe"
  $Output = & $Exe version 2>&1 | Out-String
  Assert-Condition ($LASTEXITCODE -eq 0) "gloom version failed: $Output"
  Write-Host $Output

  $Path = [string]$Environment.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $Entries = @($Path -split ';' | Where-Object { $_.TrimEnd('\') -eq $Dir })
  Assert-Condition ($Entries.Count -eq 1) "Expected $Dir on the user PATH once, found it $($Entries.Count) times in: $Path"
  # Entries written with %VARIABLES% keep them.
  if ($OriginalPath -and $OriginalPath.Contains('%')) {
    Assert-Condition ($Path.StartsWith($OriginalPath.TrimEnd(';'))) "The user PATH lost its unexpanded entries: $Path"
  }
} finally {
  if ($HadPath) { $Environment.SetValue('Path', $OriginalPath, $OriginalKind) } else { $Environment.DeleteValue('Path', $false) }
  $Environment.Dispose()
  Remove-Item -Recurse -Force -Path $Work -ErrorAction SilentlyContinue
  Remove-Item -Path Env:GLOOM_INSTALL_DIR -ErrorAction SilentlyContinue
}
