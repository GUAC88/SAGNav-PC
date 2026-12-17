; SAG NAV Windows installer (Inno Setup 6). Build with tools\build_installers.ps1
;   default      Full: every voice, Fast + Best voice recognition
;   /DDemo       Demo: simulated SAGs, small metro map, 1 voice; installs beside the real app, never replaces it
; Installs per user (no admin) because the app updates its own offline map inside its folder.

#define AppVer "1.2.1"
#ifdef Demo
  #define Edition "Demo"
  #define Name "SAG NAV Demo"
#else
  #define Edition "Full"
  #define Name "SAG NAV"
#endif

[Setup]
#ifdef Demo
AppId=SAGNav-Oklahoma-Demo
#else
AppId=SAGNav-Oklahoma
#endif
AppName={#Name}
AppPublisher=KJ5JDO
AppVersion={#AppVer}
AppVerName={#Name} {#AppVer}
DefaultDirName={localappdata}\Programs\{#Name}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
SetupIconFile=oknav.ico
UninstallDisplayIcon={app}\SAGNav.exe
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=no
OutputDir=..\installers
#ifdef Demo
OutputBaseFilename=SAGNav-Demo-Setup
#else
OutputBaseFilename=SAGNav-{#AppVer}-{#Edition}-Setup
#endif

[Tasks]
Name: desktopicon; Description: "Create a Desktop shortcut"

[InstallDelete]
; clear the old program files when updating
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "..\SAGNav.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\THIRD-PARTY.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\SAG NAV Manual.pdf"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\Get Offline Map.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\_internal\*"; DestDir: "{app}\_internal"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\web\*"; DestDir: "{app}\web"; Excludes: "*.pmtiles,*.part"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef Demo
Source: "demo\oklahoma.pmtiles"; DestDir: "{app}\web\offline"; Flags: ignoreversion nocompression
Source: "demo\demo.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\voices\en_US-lessac-medium.*"; DestDir: "{app}\voices"; Flags: ignoreversion
#else
Source: "..\web\offline\oklahoma.pmtiles"; DestDir: "{app}\web\offline"; Flags: ignoreversion nocompression
Source: "..\sample routes\*"; DestDir: "{app}\sample routes"; Flags: ignoreversion recursesubdirs
Source: "get_offline_map.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "pmtiles.exe"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "..\speech\vosk-model-small-en-us-0.15\*"; DestDir: "{app}\speech\vosk-model-small-en-us-0.15"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\speech\whisper-base.en\*"; DestDir: "{app}\speech\whisper-base.en"; Excludes: ".cache"; Flags: ignoreversion recursesubdirs
#endif
#ifndef Demo
; Alan is marked "all rights reserved", so it is not handed out. Copies that already have it keep it.
Source: "..\voices\*"; DestDir: "{app}\voices"; Excludes: "en_GB-alan-medium.*"; Flags: ignoreversion
Source: "..\speech\whisper-small.en\*"; DestDir: "{app}\speech\whisper-small.en"; Excludes: ".cache"; Flags: ignoreversion recursesubdirs
#endif

[Icons]
Name: "{autoprograms}\{#Name}"; Filename: "{app}\SAGNav.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\{#Name}"; Filename: "{app}\SAGNav.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\SAGNav.exe"; Description: "Start {#Name}"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: files; Name: "{app}\selftest.txt"
Type: files; Name: "{app}\web\offline\oklahoma.pmtiles.part"

[Code]
const
  WV2 = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasWebView2: Boolean;
var
  v: String;
begin
  Result := (RegQueryStringValue(HKLM32, 'SOFTWARE\' + WV2, 'pv', v) or
             RegQueryStringValue(HKCU, 'Software\' + WV2, 'pv', v)) and (v <> '') and (v <> '0.0.0.0');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and not HasWebView2 then
    SuppressibleMsgBox('SAG NAV needs the free Microsoft Edge WebView2 Runtime, which is not on this computer.' + #13#10#13#10 +
      'Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 before starting SAG NAV.',
      mbInformation, MB_OK, IDOK);
end;
