param(
  [switch]$ExtractOnly,
  # A larger installer built in seconds instead of minutes, for a check that only installs it. Releases never use it.
  [switch]$Quick
)

$ErrorActionPreference = "Stop"

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$PackageJson = Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
# Electrobun builds for the machine it runs on: win-x64, or win-arm64 on
# Windows on Arm. The build's update manifest says which it made.
$Manifest = Get-ChildItem -LiteralPath (Join-Path $Root "artifacts") -Filter "stable-win-*-update.json" -ErrorAction SilentlyContinue | Select-Object -First 1
$Platform = if ($Manifest -and $Manifest.Name -match '^stable-(win-(x64|arm64))-update\.json$') { $Matches[1] } elseif ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "win-arm64" } else { "win-x64" }
$Arch = $Platform.Substring("win-".Length)
$ArchivePath = Join-Path $Root "artifacts\stable-$Platform-Gloom.tar.zst"
$ExtractRoot = Join-Path $Root "build\stable-$Platform\Gloom-inno-source"
$SourceDir = Join-Path $ExtractRoot "Gloom"
$OutputDir = Join-Path $Root "artifacts"
$InstallerScript = Join-Path $Root "scripts\windows-installer.iss"

if (-not (Test-Path $ArchivePath)) {
  throw "Windows desktop bundle archive not found: $ArchivePath"
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

if (Test-Path $ExtractRoot) {
  Remove-Item -Recurse -Force $ExtractRoot
}
New-Item -ItemType Directory -Force -Path $ExtractRoot | Out-Null

# The zig-zstd the build ships in the app: Electrobun 2 clears its build
# folder once it has packed it, so it comes from where Hutch keeps Electrobun
# for this machine.
$Zstd = @(
  @(Join-Path $Root "build\stable-$Platform\Gloom\bin\zig-zstd.exe") | Where-Object { Test-Path -LiteralPath $_ }
  Get-ChildItem -Path (Join-Path $env:USERPROFILE ".hutch\releases\electrobun") -Recurse -Filter "zig-zstd.exe" -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -like "*\$Platform\*" -or $_.FullName -like "*\windows-$Arch\*" } |
    Select-Object -ExpandProperty FullName
) | Select-Object -First 1
if (-not $Zstd) {
  throw "zig-zstd.exe was not found in the build or under ~\.hutch\releases\electrobun"
}
Write-Host "Unpacking with $Zstd"

$TarPath = Join-Path $ExtractRoot "Gloom.tar"
& $Zstd decompress -i $ArchivePath -o $TarPath
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

tar -xf $TarPath -C $ExtractRoot
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
Remove-Item -Force $TarPath

if (-not (Test-Path $SourceDir)) {
  throw "Windows desktop bundle was not extracted: $SourceDir"
}

$Launcher = Join-Path $SourceDir "bin\launcher"
$LauncherExe = Join-Path $SourceDir "bin\launcher.exe"
if ((Test-Path $Launcher) -and (-not (Test-Path $LauncherExe))) {
  Rename-Item -Path $Launcher -NewName "launcher.exe"
}

if ($ExtractOnly) {
  Write-Host "Extracted Windows desktop package: $SourceDir"
  return
}

$Candidates = @()
if ($env:ISCC_EXE) {
  $Candidates += $env:ISCC_EXE
}
$Candidates += @(
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
  "${env:ProgramFiles}\Inno Setup 6\ISCC.exe"
)

$Iscc = $Candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $Iscc) {
  throw "ISCC.exe was not found. Install Inno Setup 6 or set ISCC_EXE."
}

# In a release job that set Windows signing up, Inno Setup signs the setup it
# writes and the copy of its engine the setup runs from the temp folder, which
# Windows blocks unsigned, with scripts/windows-signing.ts as its Sign Tool.
# Inno puts in $q for a quote and $f for the file to sign.
$SignArgs = @()
if ($env:GLOOM_WINDOWS_SIGNING) {
  $Bun = (Get-Command bun -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $Signer = Join-Path $Root "scripts\windows-signing.ts"
  $SignArgs = @("/DSignSetup", "/Sgloomsign=`$q$Bun`$q `$q$Signer`$q sign `$f")
}

$CompressionArgs = @()
if ($Quick) { $CompressionArgs = @("/DCompression=zip/1") }

& $Iscc `
  "/DAppVersion=$($PackageJson.version)" `
  "/DArch=$Arch" `
  "/DSourceDir=$SourceDir" `
  "/DOutputDir=$OutputDir" `
  @CompressionArgs `
  @SignArgs `
  $InstallerScript

if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

$InstallerPath = Join-Path $OutputDir "GloomSetup.exe"
if (-not (Test-Path $InstallerPath)) {
  throw "Expected installer was not created: $InstallerPath"
}

$PrefixedInstallerPath = Join-Path $OutputDir "stable-$Platform-GloomSetup.exe"
Copy-Item -Force $InstallerPath $PrefixedInstallerPath
Write-Host "Created installer: $PrefixedInstallerPath"
