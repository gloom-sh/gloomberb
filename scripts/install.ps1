# Installs the Gloom terminal command on Windows from the latest release:
#
#   irm https://gloom.sh/install.ps1 | iex
#
# It puts gloom.exe in %USERPROFILE%\.local\bin (GLOOM_INSTALL_DIR picks
# another folder) and adds that folder to your PATH. No admin rights needed.
# The desktop app, which includes the command, has its own installer:
# https://gloom.sh/download

function Install-Gloom {
  # Preferences set here stay in this function, not in the shell that ran `iex`.
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell 5.1 downloads many times slower while it draws a progress bar.
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Repo = 'gloom-sh/gloomberb'
  $Mirror = 'https://downloads.gloom.sh'
  $Releases = "https://github.com/$Repo/releases"
  $Asset = 'gloom-windows-x64.exe.gz'
  $InstallDir = if ($env:GLOOM_INSTALL_DIR) { $env:GLOOM_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.local\bin' }
  $InstallDir = $InstallDir.TrimEnd('\')

  # A 32-bit PowerShell on 64-bit Windows reports x86 here and the machine in PROCESSOR_ARCHITEW6432.
  $Arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($Arch -eq 'ARM64') {
    Write-Host "Windows on Arm: installing the x64 build, which runs through Windows' built-in emulation."
  } elseif ($Arch -ne 'AMD64') {
    throw "Unsupported architecture: $Arch. Gloom needs 64-bit Windows."
  }

  # Read only GitHub's first redirect. Later redirects use temporary storage URLs.
  Add-Type -AssemblyName System.Net.Http
  function Get-ReleaseLocation {
    $Handler = New-Object System.Net.Http.HttpClientHandler
    $Handler.AllowAutoRedirect = $false
    $Client = New-Object System.Net.Http.HttpClient($Handler)
    $Client.Timeout = [TimeSpan]::FromSeconds(10)
    $Response = $null
    try {
      $Response = $Client.GetAsync("$Releases/latest/download/$Asset.sha256").GetAwaiter().GetResult()
      return [string]$Response.Headers.Location
    } finally {
      if ($Response) { $Response.Dispose() }
      $Client.Dispose()
    }
  }

  # A request timeout misses a connection that keeps trickling bytes.
  # Count bytes received in ten-second windows, including time waiting for data.
  function Get-Archive {
    param([string]$Source, [switch]$AllowSlow)
    $Client = New-Object System.Net.Http.HttpClient
    $MinBytesPerSecond = 300000
    $IdleTimeoutMs = 10000
    $Stream = $null
    $OutFile = [IO.File]::Create($Archive)
    try {
      $StreamTask = $Client.GetStreamAsync($Source)
      if (-not $StreamTask.Wait(10000)) { return $false }
      $Stream = $StreamTask.Result
      $Buffer = New-Object byte[] 65536
      $Window = [Diagnostics.Stopwatch]::StartNew()
      $Bytes = 0
      while ($true) {
        $Read = $Stream.ReadAsync($Buffer, 0, $Buffer.Length)
        do {
          # On the mirror and final retry, each successful read resets the idle timeout.
          $Remaining = $IdleTimeoutMs
          if (-not $AllowSlow) { $Remaining = [Math]::Max(0, (10000 - [int]$Window.ElapsedMilliseconds)) }
          $Done = $Read.Wait($Remaining)
          if ($AllowSlow -and -not $Done) { return $false }
          if ($Done) {
            if ($Read.Result -eq 0) { return $true }
            $OutFile.Write($Buffer, 0, $Read.Result)
            $Bytes += $Read.Result
          }
          if (-not $AllowSlow -and (-not $Done -or $Window.ElapsedMilliseconds -ge 10000)) {
            if ($Bytes -lt ($MinBytesPerSecond * 10)) { return $false }
            $Window.Restart()
            $Bytes = 0
          }
        } until ($Done)
      }
    } catch [System.Management.Automation.MethodInvocationException] {
      return $false
    } finally {
      if ($Stream) { $Stream.Dispose() }
      $OutFile.Dispose()
      $Client.Dispose()
    }
  }

  # The checksum always comes from GitHub, even when the mirror serves the archive.
  $Location = Get-ReleaseLocation
  $Pattern = '^' + [regex]::Escape("$Releases/download/") + '(v[0-9]+\.[0-9]+\.[0-9]+)' + [regex]::Escape("/$Asset.sha256") + '$'
  if ($Location -cnotmatch $Pattern) { throw "Could not resolve the GitHub release for $Asset. Nothing was installed." }
  $Tag = $Matches[1]
  $Url = "$Releases/download/$Tag/$Asset"

  $Temp = Join-Path ([IO.Path]::GetTempPath()) ("gloom-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $Temp | Out-Null
  try {
    # Nothing is installed unverified: a checksum that cannot be read, or that does not match, stops here.
    $ChecksumFile = Join-Path $Temp "$Asset.sha256"
    try {
      Invoke-WebRequest -Uri "$Url.sha256" -OutFile $ChecksumFile -UseBasicParsing
    } catch {
      throw "Could not read the SHA-256 checksum for $Asset from $Url.sha256. Nothing was installed. Try again in a minute, or download Gloom from https://gloom.sh/download"
    }
    $Expected = "$(@((Get-Content -Raw -Path $ChecksumFile) -split '\s+' | Where-Object { $_ })[0])".ToLowerInvariant()
    if ($Expected -notmatch '^[0-9a-f]{64}$') { throw "$Url.sha256 holds no SHA-256 checksum. Nothing was installed." }

    $Archive = Join-Path $Temp $Asset
    Write-Host "Downloading $Asset from $Url"
    if (-not (Get-Archive $Url)) {
      Write-Host "GitHub download failed or was too slow. Trying the mirror for $Asset."
      # Get-Archive truncates the partial file before each attempt.
      if (-not (Get-Archive "$Mirror/$Tag/$Asset" -AllowSlow)) {
        Write-Host "Mirror unavailable. Retrying GitHub without the speed limit."
        if (-not (Get-Archive $Url -AllowSlow)) { throw "Could not download $Asset. Nothing was installed." }
      }
    }
    $Actual = (Get-FileHash -Path $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($Actual -ne $Expected) { throw "SHA-256 mismatch for $Asset. Nothing was installed." }
    Write-Host "Verified SHA-256 for $Asset."

    Write-Host 'Extracting...'
    $Exe = Join-Path $Temp 'gloom.exe'
    $In = [IO.File]::OpenRead($Archive)
    try {
      $Gzip = New-Object IO.Compression.GZipStream($In, [IO.Compression.CompressionMode]::Decompress)
      $Out = [IO.File]::Create($Exe)
      try { $Gzip.CopyTo($Out) } finally { $Out.Dispose(); $Gzip.Dispose() }
    } finally {
      $In.Dispose()
    }

    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $Dest = Join-Path $InstallDir 'gloom.exe'
    try {
      Move-Item -Force -Path $Exe -Destination $Dest
    } catch {
      throw "Could not replace $Dest, which is probably running. Quit gloom, then run this again."
    }
    Write-Host "Installed gloom to $Dest"

    # The user's PATH as written, %VARIABLES% unexpanded, so writing it back keeps them.
    $Environment = (Get-Item -Path 'HKCU:').OpenSubKey('Environment', $true)
    try {
      $Path = [string]$Environment.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $Listed = @($Path -split ';' | Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') })
      if ($Listed -notcontains $InstallDir) {
        $Kind = if ($Path -and $Environment.GetValueNames() -contains 'Path') { $Environment.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $Environment.SetValue('Path', (@($Path.TrimEnd(';'), $InstallDir) | Where-Object { $_ }) -join ';', $Kind)
        # Tells Explorer, and the terminals it opens next, that the environment changed.
        [Environment]::SetEnvironmentVariable('GLOOM_INSTALL_PATH_CHANGED', '1', 'User')
        [Environment]::SetEnvironmentVariable('GLOOM_INSTALL_PATH_CHANGED', $null, 'User')
        Write-Host "Added $InstallDir to your PATH. Open a new terminal window, then run 'gloom'."
      } else {
        Write-Host "Run 'gloom' to start."
      }
    } finally {
      $Environment.Dispose()
    }
    if (@($env:Path -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $InstallDir) { $env:Path = "$env:Path;$InstallDir" }
  } finally {
    Remove-Item -Recurse -Force -Path $Temp -ErrorAction SilentlyContinue
  }
}

# Keep the call last: a download cut short must not begin installing.
Install-Gloom
