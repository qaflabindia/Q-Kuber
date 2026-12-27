#!/usr/bin/env bash
# One entry point for a reusable synthetic demo on the local Docker deployment.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  printf '%s\n' 'Usage: scripts/setup-demo.sh [--sign-in]' \
    'Creates or verifies the Aster demo on the Docker stack at http://localhost:3000.' \
    'Use --sign-in to open the demo in your browser with its registered passkey.' \
    'For a running stack on another loopback port, set KUBER_DEMO_PORT.' \
    'To select the initial data range, set KUBER_DEMO_FROM and KUBER_DEMO_TO (YYYY-MM-DD).'
  exit 0
fi
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --sign-in ) ]]; then
  printf '%s\n' 'Usage: scripts/setup-demo.sh [--sign-in]' >&2
  exit 2
fi
for command in docker node curl tar; do
  command -v "$command" >/dev/null || { printf '%s is required.\n' "$command" >&2; exit 1; }
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) { console.error("Node.js 22 or later is required."); process.exit(1); }'

port="${KUBER_DEMO_PORT:-3000}"
[[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) || { echo 'Invalid KUBER_DEMO_PORT.' >&2; exit 2; }
origin="http://localhost:$port"
# Docker Desktop may report a bind mount's source with its own /host_mnt prefix; use the path on this computer.
host_path() {
  if [[ "$1" == /host_mnt/* && ! -e "$1" ]]; then printf '%s\n' "${1#/host_mnt}"; else printf '%s\n' "$1"; fi
}
web_project() {
  # Match the published host port, then select Core from the very same Compose project.
  docker ps --filter 'label=com.docker.compose.service=web' \
    --format '{{.Label "com.docker.compose.project"}}|{{.Ports}}' |
    awk -F'|' -v port="127.0.0.1:$port->3000/tcp" '$1 != "" { n = split($2, ports, ", "); for (i=1; i<=n; i++) if (ports[i] == port) print $1 }'
}
project="$(web_project)"
if [[ -z "$project" ]]; then
  if curl --noproxy '*' --silent --max-time 3 --head "$origin" >/dev/null; then
    echo "Port $port is in use by something other than a loopback-bound Kuber Docker web service." >&2
    exit 1
  fi
  [[ "$port" == 3000 ]] || { echo "Start the Kuber Docker stack on port $port first." >&2; exit 1; }
  echo "Starting the local Kuber Docker stack."
  # A stopped local deployment can be from a different checkout. Use its original configuration.
  prior_web="$(docker ps -aq --filter 'label=com.docker.compose.project=kuber' --filter 'label=com.docker.compose.service=web')"
  if [[ -n "$prior_web" ]]; then
    prior_dir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$prior_web")"
    prior_ca="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/certs/ca.crt"}}{{.Source}}{{end}}{{end}}' "$prior_web")"
    prior_ca="$(host_path "$prior_ca")"
    [[ -x "$prior_dir/kuber" && "$prior_ca" == /*/certs/ca.crt ]] || {
      echo 'The stopped Kuber stack must be started from its original checkout.' >&2; exit 1;
    }
    (cd "$prior_dir" && KUBER_HOME="${prior_ca%/certs/ca.crt}" ./kuber --project-name kuber up -d --no-build --wait --wait-timeout 180)
  else
    [[ -f "${KUBER_HOME:-$HOME/.kuber}/secrets.env" ]] || ./scripts/secure-setup.sh
    ./kuber --project-name kuber up -d --wait --wait-timeout 900
  fi
  project="$(web_project)"
fi
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo "No unique Kuber Docker web service found on $origin." >&2; exit 1; }
core="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter 'label=com.docker.compose.service=core')"
[[ "$core" =~ ^[0-9a-f]{12,64}$ ]] || { echo "Expected one running Core container in $project." >&2; exit 1; }
core_keys="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/kuber/master.keys"}}{{.Source}}{{end}}{{end}}' "$core")"
core_keys="$(host_path "$core_keys")"
[[ "$core_keys" == /*/master.keys && -f "$core_keys" ]] || { echo 'Could not locate the local Kuber data directory.' >&2; exit 1; }

curl --noproxy '*' --fail --silent --show-error --max-time 15 "$origin/signin" >/dev/null
docker exec --user node "$core" node -e '
  const base = "https://core:" + (process.env.PORT || "8080");
  Promise.all(["/healthz", "/readyz"].map(async path => {
    const response = await fetch(base + path, {signal: AbortSignal.timeout(10000)});
    const health = await response.json();
    if (!response.ok || !health.ok || (path === "/healthz" && !health.relay?.ok)) throw new Error(path + " is not healthy");
  })).catch(error => { console.error(error.message); process.exitCode = 1; });
'

umask 077
directory="${core_keys%/master.keys}/demo-runs/local-$project"
mkdir -p "$directory"
chmod 700 "$directory"
report="$directory/report.json"
if [[ ! -f "$report" ]]; then
  (
    lock="$directory/.seed-lock"
    mkdir "$lock" || { echo "Demo setup is already running. Lock: $lock" >&2; exit 1; }
    temp=""
    cleanup() {
      [[ -z "$temp" ]] || rm -f -- "$temp"
      rmdir "$lock"
    }
    trap cleanup EXIT
    if [[ -f "$report" ]]; then exit 0; fi

    to="${KUBER_DEMO_TO:-$(TZ=Asia/Kolkata date +%F)}"
    from="${KUBER_DEMO_FROM:-$(node -e '
      const date = new Date(process.argv[1] + "T00:00:00Z");
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth() - 1);
      console.log(date.toISOString().slice(0, 10));
    ' "$to")}"
    temp="$(mktemp "$directory/.report.XXXXXXXX")"
    log="$directory/seed-$(date -u '+%Y%m%dT%H%M%SZ').log"
    echo "Seeding the Aster demo in Docker project $project for $from through $to."
    # Use the deployed Core, schema, and keys. Stage just the fixture, including on older images.
    if ! COPYFILE_DISABLE=1 tar -cf - scripts/seed-demo.ts scripts/demo-fixture.ts scripts/demo-review.ts \
        scripts/demo-approvals.ts scripts/demo-passkey.ts |
      docker exec --interactive --user node --workdir /app --env "KUBER_DEMO_LOCAL_ORIGIN=$origin" "$core" sh -ec '
        scratch=$(mktemp -d /tmp/kuber-demo.XXXXXXXX)
        trap '"'"'case "$scratch" in /tmp/kuber-demo.*) rm -rf -- "$scratch";; esac'"'"' EXIT
        for entry in apps tests node_modules package.json; do ln -s "/app/$entry" "$scratch/$entry"; done
        tar -xf - -C "$scratch"
        node --import tsx "$scratch/scripts/seed-demo.ts" "$@"
      ' seed-demo --from "$from" --to "$to" >"$temp" 2>"$log"; then
      echo "Demo seeding failed. See the private log at $log." >&2
      exit 1
    fi
    mv "$temp" "$report"
    temp=""
  )
else
  echo "Reusing the Aster demo in Docker project $project."
fi

exec node --experimental-strip-types scripts/demo-access.ts "$origin" "$directory" "${1:-}"
