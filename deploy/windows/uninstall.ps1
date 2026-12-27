# Removes the connector from this PC. Run as Administrator. Keeps the settings and logs in ProgramData unless -Purge is given.
# The pairing stays in Kuber until an administrator revokes the connector on the migration page: do that too.
param([switch]$Purge)
$ErrorActionPreference = "Stop"
$task = "Kuber Tally Connector"
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $task -Confirm:$false }
Remove-Item -Recurse -Force (Join-Path $env:ProgramFiles "Kuber Tally Connector") -ErrorAction SilentlyContinue
if ($Purge) { Remove-Item -Recurse -Force (Join-Path $env:ProgramData "KuberTallyConnector") -ErrorAction SilentlyContinue }
Write-Host "Removed. Revoke this connector in Kuber (migration page) so its pairing stops working."
