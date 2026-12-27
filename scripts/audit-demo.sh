#!/usr/bin/env bash
# Live, read-only export. The output intentionally excludes passkey codes.
set -euo pipefail
if [[ "$#" != 1 || "$1" == --help ]]; then
  echo 'Usage: scripts/audit-demo.sh /path/to/demo-run.json'
  exit "$(( $# != 1 ))"
fi
report=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
[[ -f "$report" && -r "$report" ]] || { echo "Demo report is unreadable: $report" >&2; exit 2; }
cd "$(dirname "$0")/.."
. scripts/vm-compose.sh
vm_compose exec -T -u node core node --import tsx scripts/audit-demo.ts <"$report"
