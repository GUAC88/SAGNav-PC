; SAG NAV Windows installer (Inno Setup 6). Build both versions with tools\build_installers.ps1
;   default      Full: every voice, Fast + Best voice recognition
;   /DLite       Lite: 2 voices, Fast voice recognition only
; Installs per user (no admin) because the app updates its own offline map inside its folder.

#define AppVer "1.1"
#ifdef Lite
  #define Edition "Lite"
#else
  #define Edition "Full"
#endif

[Setup]
AppId=SAGNav-Oklahoma
AppName=SAG NAV
AppVersion={#AppVer}
AppVerName=SAG NAV {#AppVer}
DefaultDirName={localappdata}\Programs\SAG NAV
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
OutputBaseFilename=SAGNav-{#AppVer}-{#Edition}-Setup

[Tasks]
Name: desktopicon; Description: "Create a Desktop shortcut"

[InstallDelete]
; clear the old program files when updating
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "..\SAGNav.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\Get Offline Map.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\_internal\*"; DestDir: "{app}\_internal"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\web\*"; DestDir: "{app}\web"; Excludes: "*.pmtiles,*.part"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\web\offline\oklahoma.pmtiles"; DestDir: "{app}\web\offline"; Flags: ignoreversion nocompression
Source: "..\sample routes\*"; DestDir: "{app}\sample routes"; Flags: ignoreversion recursesubdirs
Source: "get_offline_map.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "pmtiles.exe"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "..\speech\vosk-model-small-en-us-0.15\*"; DestDir: "{app}\speech\vosk-model-small-en-us-0.15"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\speech\whisper-base.en\*"; DestDir: "{app}\speech\whisper-base.en"; Excludes: ".cache"; Flags: ignoreversion recursesubdirs
#ifdef Lite
Source: "..\voices\en_GB-alan-medium.*"; DestDir: "{app}\voices"; Flags: ignoreversion
Source: "..\voices\en_US-lessac-medium.*"; DestDir: "{app}\voices"; Flags: ignoreversion
#else
Source: "..\voices\*"; DestDir: "{app}\voices"; Flags: ignoreversion
Source: "..\speech\whisper-small.en\*"; DestDir: "{app}\speech\whisper-small.en"; Excludes: ".cache"; Flags: ignoreversion recursesubdirs
#endif

[Icons]
Name: "{autoprograms}\SAG NAV"; Filename: "{app}\SAGNav.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\SAG NAV"; Filename: "{app}\SAGNav.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\SAGNav.exe"; Description: "Start SAG NAV"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent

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
