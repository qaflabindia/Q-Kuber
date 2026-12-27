# Installs the Kuber Tally connector on the PC that runs Tally. Run as Administrator, from the folder the installer unpacked.
#   .\install.ps1 -Server https://app.example -Tenant acme -Code KC-XXXX-XXXX [-Name "Accounts PC"] [-Company "Kaveri Traders" -From 2025-04-01]
# Outbound HTTPS only: no port is opened and no firewall rule is added. It does not touch Tally.
# NOT YET RUN ON WINDOWS (S7/S14 need a Windows machine). Unsigned until a code-signing certificate exists.
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$Tenant,
  [Parameter(Mandatory = $true)][string]$Code,
  [string]$Name = $env:COMPUTERNAME,
  [string]$Company,
  [string]$From
)
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run this as Administrator." }
$here    = Split-Path -Parent $MyInvocation.MyCommand.Path
$program = Join-Path $env:ProgramFiles "Kuber Tally Connector"
$state   = Join-Path $env:ProgramData "KuberTallyConnector"
$node    = Join-Path $program "node\node.exe"
$task    = "Kuber Tally Connector"

# Program files: the connector, the Node runtime it came with, the launcher.
New-Item -ItemType Directory -Force -Path $program | Out-Null
Copy-Item -Recurse -Force (Join-Path $here "app")  (Join-Path $program "app")
Copy-Item -Recurse -Force (Join-Path $here "node") (Join-Path $program "node")
Copy-Item -Force (Join-Path $here "launcher.ps1") $program

# State: the key, the settings and the logs of this PC. Only SYSTEM and Administrators may read it.
New-Item -ItemType Directory -Force -Path $state | Out-Null
icacls $state /inheritance:r /grant "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null
$env:KUBER_CONNECTOR_DIR = $state

# Pair with Kuber (the one-time code comes from the migration page) and, when given, choose the company.
& $node (Join-Path $program "app\cli.ts") pair --server $Server --tenant $Tenant --code $Code --name $Name
if ($LASTEXITCODE -ne 0) { throw "Pairing failed: check the code (it works once, for 24 hours) and that this PC can reach $Server." }
if ($Company -and $From) { & $node (Join-Path $program "app\cli.ts") choose --company $Company --from $From }

# Run at start-up as SYSTEM, restart if it stops.
$action    = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $program 'launcher.ps1')`""
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings  = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $task
Write-Host "Installed. Check it with:  `"$node`" `"$(Join-Path $program 'app\cli.ts')`" status"
