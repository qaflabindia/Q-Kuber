#!/usr/bin/env bash
# Run the pilot against the running stack (./kuber up): see scripts/pilot/run.ts.
set -euo pipefail
cd "$(dirname "$0")/../.."
export KUBER_HOME="${KUBER_HOME:-$HOME/.kuber}"
export NODE_EXTRA_CA_CERTS="$KUBER_HOME/certs/ca.crt"
exec npx tsx scripts/pilot/run.ts "$@"
