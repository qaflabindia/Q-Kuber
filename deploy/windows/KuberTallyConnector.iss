; Inno Setup script for the Kuber Tally connector installer. Not built or run yet: it needs Inno Setup, a Windows PC to test on, the
; Node runtime to bundle (a pinned Node 22 LTS zip, checked against its published SHA-256) and a code-signing certificate.
[Setup]
AppName=Kuber Tally Connector
AppVersion=0.1.0
DefaultDirName={tmp}\KuberTallyConnectorSetup
PrivilegesRequired=admin
OutputBaseFilename=KuberTallyConnectorSetup
Compression=lzma2
; SignTool=kubersign $f      <- enable once the certificate exists and a signtool command "kubersign" is defined in the IDE

[Files]
Source: "..\..\apps\tally-connector\src\*"; DestDir: "{tmp}\KuberTallyConnectorSetup\app"; Flags: recursesubdirs
Source: "..\..\apps\tally-connector\package.json"; DestDir: "{tmp}\KuberTallyConnectorSetup\app"
Source: "node\*"; DestDir: "{tmp}\KuberTallyConnectorSetup\node"; Flags: recursesubdirs
Source: "install.ps1"; DestDir: "{tmp}\KuberTallyConnectorSetup"
Source: "launcher.ps1"; DestDir: "{tmp}\KuberTallyConnectorSetup"
Source: "uninstall.ps1"; DestDir: "{tmp}\KuberTallyConnectorSetup"

[Run]
; The pairing values come from a custom wizard page (server, workspace, one-time code) that still has to be written.
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{tmp}\KuberTallyConnectorSetup\install.ps1"" -Server ""{code:Server}"" -Tenant ""{code:Tenant}"" -Code ""{code:PairCode}"""; Flags: runhidden waituntilterminated
