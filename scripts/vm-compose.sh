#!/usr/bin/env bash
# Source from scripts that have already changed into the platform directory.
export KUBER_VM_PROJECT="${KUBER_VM_PROJECT:-kuber-vm}"
export KUBER_HOME="${KUBER_HOME:-$HOME/.${KUBER_VM_PROJECT}}"

vm_mcp_enabled() {
  grep -qx 'KUBER_VM_MCP_ENABLED=true' "$KUBER_HOME/secrets.env"
}

# Reports what the retention rule would remove; deletes only when the operator has set KUBER_VM_PRUNE=apply.
# Never fails the deploy that called it.
vm_retention() {
  local mode=()
  if grep -qx 'KUBER_VM_PRUNE=apply' "$KUBER_HOME/secrets.env"; then mode=(--apply); fi
  bash scripts/vm-prune.sh ${mode[@]+"${mode[@]}"} || echo "retention did not finish; the deploy itself succeeded" >&2
}

vm_compose() {
  local files=(-f docker-compose.yml -f deploy/compose.vm.yml)
  if vm_mcp_enabled; then files+=(-f deploy/compose.vm-mcp.yml); fi
  # Host-specific overlay (public domain, Caddy network, operator binding); lives only on the VM.
  if [[ -f deploy/compose.vm-public.yml ]]; then files+=(-f deploy/compose.vm-public.yml); fi
  # The ledger (INT-ANCHOR-01) joins once scripts/ledger-setup.sh has created it (or while it is creating it).
  local envs=(--env-file "$KUBER_HOME/secrets.env")
  if [[ -f "$KUBER_HOME/fabric/anchor.env" || -n "${KUBER_LEDGER_SETUP:-}" ]]; then files+=(-f docker-compose.ledger.yml); fi
  if [[ -f "$KUBER_HOME/fabric/anchor.env" ]]; then envs+=(--env-file "$KUBER_HOME/fabric/anchor.env"); fi
  docker compose --project-name "$KUBER_VM_PROJECT" "${envs[@]}" "${files[@]}" "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  cd "$(dirname "$0")/.."
  vm_compose "$@"
  # A deploy ends in `up`: apply the retention rule then (docs/docker-vm-demo.md, "Disk use").
  if [[ "${1:-}" == up ]]; then vm_retention; fi
fi
