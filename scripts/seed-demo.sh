#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: scripts/seed-demo.sh --from YYYY-MM-DD --to YYYY-MM-DD [--seed INTEGER]'
  exit 0
fi
. scripts/vm-compose.sh
umask 077
directory="$KUBER_HOME/demo-runs"
mkdir -p "$directory"
chmod 700 "$directory"
report=$(mktemp "$directory/demo.XXXXXXXX")
trap 'rm -f "$report"' EXIT
if vm_compose exec -T -u node core node --import tsx scripts/seed-demo.ts "$@" >"$report" 2> >(tee "$report.log" >&2); then
  mv "$report" "$report.json"
  echo "Demo report and one-time passkey enrolment codes: $report.json"
else
  echo "Demo seed log: $report.log" >&2
  exit 1
fi
