#!/usr/bin/env bash
# Run on the Docker VM (or locally with Docker Desktop).
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'USAGE'
Usage: scripts/install-vm.sh [--from YYYY-MM-DD --to YYYY-MM-DD [--seed INTEGER]]
                             [--mcp-tenant WORKSPACE --mcp-book BOOK]
       scripts/install-vm.sh --verify

Requires Docker Engine and Compose v2.24.4+, OpenSSL and curl.
Set KUBER_VM_PROJECT, KUBER_HOME or KUBER_VM_WEB_PORT to override VM defaults.
With no dates, installs the platform. With dates, also creates a fresh synthetic group.
Set the MCP workspace and book to provision or reuse grants for Codex, Claude, Cursor and Antigravity (requires Python 3).
KUBER_VM_MCP_PORT overrides the loopback MCP port (8444 by default).
USAGE
}

verify_only=false
seed_args=()
mcp_tenant=""
mcp_book=""
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --verify) verify_only=true; shift ;;
    --from|--to|--seed)
      (($# >= 2)) || { usage >&2; exit 2; }
      seed_args+=("$1" "$2"); shift 2 ;;
    --mcp-tenant|--mcp-book)
      (($# >= 2)) && [[ -n "$2" && "$2" != -* ]] || { usage >&2; exit 2; }
      if [[ "$1" == --mcp-tenant ]]; then mcp_tenant="$2"; else mcp_book="$2"; fi
      shift 2 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [[ -n "$mcp_tenant" && -z "$mcp_book" || -z "$mcp_tenant" && -n "$mcp_book" ]]; then usage >&2; exit 2; fi
if $verify_only && { (("${#seed_args[@]}")) || [[ -n "$mcp_tenant" ]]; }; then usage >&2; exit 2; fi

. scripts/vm-compose.sh
for binary in docker openssl curl; do
  command -v "$binary" >/dev/null || { echo "$binary is required" >&2; exit 1; }
done
docker info --format '{{.ServerVersion}}' >/dev/null
if ! $verify_only; then
  ./scripts/secure-setup.sh
  if [[ -n "$mcp_tenant" ]]; then
    python3 scripts/provision-agent-mcp.py "$mcp_tenant" "$mcp_book" --vm
  fi
fi
vm_compose config --quiet

trap 'status=$?; if ((status)); then vm_compose ps -a >&2 || true; fi' EXIT
if ! $verify_only; then
  vm_compose up -d --build --wait --wait-timeout "${KUBER_VM_WAIT_SECONDS:-900}"
fi

vm_compose exec -T -u node core node --import tsx scripts/check-vm.ts
curl --fail --silent --show-error --max-time 15 "http://localhost:${KUBER_VM_WEB_PORT:-3000}/signin" >/dev/null
echo "Web sign-in is reachable at http://localhost:${KUBER_VM_WEB_PORT:-3000}/signin"
if vm_mcp_enabled; then
  mcp_url="https://localhost:${KUBER_VM_MCP_PORT:-8444}/mcp"
  status="$(curl --noproxy '*' --silent --show-error --max-time 15 --cacert "$KUBER_HOME/certs/ca.crt" \
    --output /dev/null --write-out '%{http_code}' --request POST "$mcp_url")"
  [[ "$status" == 401 ]] || { echo "Expected the MCP endpoint to require a bearer token (HTTP 401), got $status." >&2; exit 1; }
  echo "MCP is reachable at $mcp_url and requires a bearer token."
fi
if (("${#seed_args[@]}")); then
  ./scripts/seed-demo.sh "${seed_args[@]}"
fi
if ! $verify_only; then vm_retention; fi
