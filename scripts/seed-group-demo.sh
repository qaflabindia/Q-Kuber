#!/usr/bin/env bash
# Seed the synthetic Aster group (holding, investment bank, airline) inside the VM's Kuber Core.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: scripts/seed-group-demo.sh [--from 2016-04-01] [--to 2026-10-31] [--seed INTEGER] [--suffix HEX]'
  exit 0
fi
. scripts/vm-compose.sh
umask 077
directory="$KUBER_HOME/demo-runs"
mkdir -p "$directory"
chmod 700 "$directory"
report=$(mktemp "$directory/group-demo.XXXXXXXX")
trap 'rm -f "$report"' EXIT
if vm_compose exec -T -u node core node --import tsx scripts/seed-group-demo.ts "$@" >"$report" 2> >(tee "$report.log" >&2); then
  mv "$report" "$report.json"
  echo "Group demo report and one-time passkey enrolment codes: $report.json"
else
  echo "Group demo seed log: $report.log" >&2
  exit 1
fi
