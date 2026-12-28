#ifndef AppVersion
#define AppVersion "0.0.0"
#endif

#ifndef Arch
#define Arch "x64"
#endif

#ifndef OutputDir
#define OutputDir "..\artifacts"
#endif

#ifndef SourceDir
#define SourceDir "..\build\stable-win-" + Arch + "\Gloom-inno-source\Gloom"
#endif

#if Arch == "arm64"
#define Architectures "arm64"
#else
#define Architectures "x64compatible"
#endif

[Setup]
AppId={{D7B2304C-840B-4E5F-956A-3D1C66E67B35}
AppName=Gloom
AppVersion={#AppVersion}
AppPublisher=Gloom
AppPublisherURL=https://gloom.sh
AppSupportURL=https://github.com/gloom-sh/gloomberb/issues
AppUpdatesURL=https://github.com/gloom-sh/gloomberb/releases
; Electrobun's folder for the app, the only one its updater updates. The app's
; first start there writes Electrobun's uninstaller, its Apps & features entry
; and its Start menu and Desktop shortcuts, so this setup leaves no uninstaller
; of its own: one in the app's folder would be gone after the first update.
; An install from an earlier setup, in Programs\Gloom or a folder the user
; picked, is uninstalled first. See PrepareToInstall.
DefaultDirName={localappdata}\com.vincelwt.gloomberb\stable\app
DisableDirPage=yes
UsePreviousAppDir=no
Uninstallable=no
DefaultGroupName=Gloom
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed={#Architectures}
ArchitecturesInstallIn64BitMode={#Architectures}
AppendDefaultDirName=no
OutputDir={#OutputDir}
OutputBaseFilename=GloomSetup
#ifndef Compression
  #define Compression "lzma2"
#endif
Compression={#Compression}
SolidCompression=yes
SetupLogging=yes
SetupIconFile={#SourceDir}\Resources\gloomberb-logo.ico
WizardStyle=modern
ChangesEnvironment=yes
ChangesAssociations=yes
#ifdef SignSetup
; A release's setup is signed, with the copy of Inno's engine it runs from the
; temp folder: Windows' Smart App Control blocks that copy unsigned, with no
; way past it. scripts/build-windows-installer.ps1 defines the Sign Tool.
SignTool=gloomsign
SignedUninstaller=yes
#endif

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; The app's folders hold one build, whole, as the updater leaves them.
Type: filesandordirs; Name: "{app}\bin"
Type: filesandordirs; Name: "{app}\Resources"
; Shortcuts an install from before the rename made under the old name.
Type: files; Name: "{autoprograms}\Gloomberb.lnk"
Type: files; Name: "{autodesktop}\Gloomberb.lnk"

; The app's first start makes Electrobun's shortcuts under the same name.
[Icons]
Name: "{autoprograms}\Gloom"; Filename: "{app}\bin\launcher.exe"; WorkingDir: "{app}\bin"; IconFilename: "{app}\Resources\gloomberb-logo.ico"

[Run]
; Use the same ownership check as startup before writing any protocol values.
; Run even on silent installs and when the user leaves Launch Gloom unchecked.
Filename: "{app}\bin\gloom-url.exe"; Parameters: "--install-protocol"; Flags: runhidden waituntilterminated; WorkingDir: "{app}\bin"
Filename: "{app}\bin\launcher.exe"; Description: "Launch Gloom"; Flags: nowait postinstall skipifsilent; WorkingDir: "{app}\bin"

[Code]
const
  EnvironmentKey = 'Environment';
  PathValueName = 'Path';
  // Where an earlier setup recorded its install, under this AppId.
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{D7B2304C-840B-4E5F-956A-3D1C66E67B35}_is1';

function PathEntry(): string;
begin
  Result := ExpandConstant('{app}\bin');
end;

function NormalizePathValue(Value: string): string;
begin
  Result := Lowercase(Value);
  StringChangeEx(Result, '"', '', True);
  while (Length(Result) > 0) and ((Result[Length(Result)] = '\') or (Result[Length(Result)] = '/')) do
    Delete(Result, Length(Result), 1);
end;

function PathContainsEntry(PathValue: string; Entry: string): Boolean;
var
  Rest: string;
  Part: string;
  SeparatorPosition: Integer;
  NormalizedEntry: string;
begin
  Result := False;
  NormalizedEntry := NormalizePathValue(Entry);

  Rest := PathValue;
  while Rest <> '' do
  begin
    SeparatorPosition := Pos(';', Rest);
    if SeparatorPosition = 0 then
    begin
      Part := Rest;
      Rest := '';
    end
    else
    begin
      Part := Copy(Rest, 1, SeparatorPosition - 1);
      Delete(Rest, 1, SeparatorPosition);
    end;

    if NormalizePathValue(Trim(Part)) = NormalizedEntry then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

procedure AddPathEntry();
var
  PathValue: string;
  Entry: string;
begin
  Entry := PathEntry();
  if not RegQueryStringValue(HKCU, EnvironmentKey, PathValueName, PathValue) then
    PathValue := '';

  if PathContainsEntry(PathValue, Entry) then
    Exit;

  if PathValue = '' then
    PathValue := Entry
  else
    PathValue := PathValue + ';' + Entry;

  RegWriteStringValue(HKCU, EnvironmentKey, PathValueName, PathValue);
end;

procedure RemovePathEntryFor(Entry: string);
var
  PathValue: string;
  Rest: string;
  Part: string;
  SeparatorPosition: Integer;
  NormalizedEntry: string;
  NextPath: string;
begin
  NormalizedEntry := NormalizePathValue(Entry);
  if not RegQueryStringValue(HKCU, EnvironmentKey, PathValueName, PathValue) then
    Exit;

  Rest := PathValue;
  NextPath := '';
  while Rest <> '' do
  begin
    SeparatorPosition := Pos(';', Rest);
    if SeparatorPosition = 0 then
    begin
      Part := Rest;
      Rest := '';
    end
    else
    begin
      Part := Copy(Rest, 1, SeparatorPosition - 1);
      Delete(Rest, 1, SeparatorPosition);
    end;

    Part := Trim(Part);
    if NormalizePathValue(Part) = NormalizedEntry then
      Continue;

    if Part = '' then
      Continue;

    if NextPath = '' then
      NextPath := Part
    else
      NextPath := NextPath + ';' + Part;
  end;

  RegWriteStringValue(HKCU, EnvironmentKey, PathValueName, NextPath);
end;

function SamePath(Left: string; Right: string): Boolean;
begin
  Result := (Left <> '') and (NormalizePathValue(Left) = NormalizePathValue(Right));
end;

// The folders an earlier setup installed into by default: they hold nothing of the user's.
function IsDefaultInstallDir(Dir: string): Boolean;
begin
  Result := SamePath(Dir, ExpandConstant('{localappdata}\Programs\Gloom')) or
    SamePath(Dir, ExpandConstant('{localappdata}\Programs\Gloomberb'));
end;

// An install from an earlier setup is uninstalled with its own uninstaller,
// which removes what it installed, its PATH entry and its shortcuts and keeps
// the user's own files in a folder they picked. Without one, its record goes
// here. One that fails (a file in use, the earlier build still open) keeps
// its record: the app tries again at its next start, from the record (see
// src/renderers/electrobun/bun/desktop/installer-folder.ts). What is left in
// a folder the setup picked goes once the uninstaller is done with it.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  PreviousDir: string;
  Uninstaller: string;
  ResultCode: Integer;
  Attempt: Integer;
  Waits: Integer;
  HasUninstaller: Boolean;
  Kept: Boolean;
begin
  Result := '';
  // An update that goes in as the app quits moves the folder this setup copies
  // into (native/windows-update-swap.cs). With this mutex, or without its record,
  // none begins; one at work is done in a moment. The app looks for the update
  // again once it runs.
  CreateMutex('GloomSetup');
  DeleteFile(ExpandConstant('{app}\..\self-extraction\gloom-update.json'));
  Attempt := 0;
  while CheckForMutexes('GloomUpdateSwap') and (Attempt < 360) do
  begin
    Sleep(250);
    Attempt := Attempt + 1;
  end;
  if CheckForMutexes('GloomUpdateSwap') then
  begin
    Result := 'Gloom is still installing an update. Run this setup again in a minute.';
    Exit;
  end;
  if not RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', PreviousDir) then
    Exit;
  HasUninstaller := False;
  if RegQueryStringValue(HKCU, UninstallKey, 'UninstallString', Uninstaller) then
  begin
    Uninstaller := RemoveQuotes(Uninstaller);
    HasUninstaller := FileExists(Uninstaller);
  end;
  Kept := False;
  if HasUninstaller then
  begin
    Log('Uninstalling the earlier install in ' + PreviousDir);
    // It hands over to a copy of itself, which removes its record last. One
    // that failed has little left to do.
    Waits := 240;
    if not Exec(Uninstaller, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      Log('Could not run ' + Uninstaller);
      Waits := 0;
    end
    else if ResultCode <> 0 then
    begin
      Log('The earlier uninstaller exited with ' + IntToStr(ResultCode));
      Waits := 10;
    end;
    Attempt := 0;
    while RegKeyExists(HKCU, UninstallKey) and (Attempt < Waits) do
    begin
      Sleep(500);
      Attempt := Attempt + 1;
    end;
    Kept := RegKeyExists(HKCU, UninstallKey);
    if Kept then
      Log('The earlier install in ' + PreviousDir + ' did not uninstall; its record stays for the app to try again');
  end
  else if RegKeyExists(HKCU, UninstallKey) then
  begin
    Log('Removing the record of the earlier install in ' + PreviousDir);
    RegDeleteKeyIncludingSubkeys(HKCU, UninstallKey);
  end;
  // This install's PATH entry takes over the `gloom` command either way.
  RemovePathEntryFor(AddBackslash(PreviousDir) + 'bin');
  // The uninstaller leaves what the app wrote there after the install. That
  // goes too, from a folder the installer picked itself only.
  if (not Kept) and IsDefaultInstallDir(PreviousDir) then
  begin
    Attempt := 0;
    while DirExists(PreviousDir) and (Attempt < 20) do
    begin
      Sleep(500);
      Attempt := Attempt + 1;
    end;
    if DirExists(PreviousDir) then
    begin
      Log('Removing what is left in the earlier install folder ' + PreviousDir);
      if not DelTree(PreviousDir, True, True, True) then
        Log('Could not remove the earlier install folder ' + PreviousDir);
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    AddPathEntry();
end;
