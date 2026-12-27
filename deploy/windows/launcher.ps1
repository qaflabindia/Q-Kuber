# Starts the connector: asks the installed copy which release to run (counting the start and rolling a release that never confirmed
# itself back), then runs that release, or the installed one when none is staged. Run by the scheduled task as SYSTEM.
$ErrorActionPreference = "Stop"
$program = Join-Path $env:ProgramFiles "Kuber Tally Connector"
$state   = Join-Path $env:ProgramData "KuberTallyConnector"
$node    = Join-Path $program "node\node.exe"
$installed = Join-Path $program "app"
$env:KUBER_CONNECTOR_DIR = $state
$version = (& $node (Join-Path $installed "cli.ts") boot | Select-Object -Last 1)
$app = $installed
if ($version) {
  $staged = Join-Path $state ("releases\" + $version)
  if (Test-Path (Join-Path $staged "cli.ts")) { $app = $staged }
}
& $node (Join-Path $app "cli.ts") run
exit $LASTEXITCODE
