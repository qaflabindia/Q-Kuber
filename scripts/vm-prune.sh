#!/usr/bin/env bash
# Retention for what each VM deploy leaves behind (docs/docker-vm-demo.md, "Disk use"). Keeps the newest
# KUBER_KEEP_ROLLBACKS (3) of each rollback artifact and caps the Docker build cache at KUBER_BUILD_CACHE_MAX (10GB).
#   sudo env KUBER_HOME=/opt/kuber-vm bash scripts/vm-prune.sh           # report only, deletes nothing
#   sudo env KUBER_HOME=/opt/kuber-vm bash scripts/vm-prune.sh --apply   # delete what the report lists
# Only names starting "before-" are candidates, so live images, scheduled or encrypted backups and
# secrets.env copies are never touched. Volumes are never touched.
set -euo pipefail
cd "$(dirname "$0")/.."

apply=false
case "${1:-}" in
  "") ;;
  --apply) apply=true ;;
  *) echo "Usage: scripts/vm-prune.sh [--apply]" >&2; exit 2 ;;
esac

project="${KUBER_VM_PROJECT:-kuber-vm}"
home="${KUBER_HOME:-$HOME/.$project}"
keep="${KUBER_KEEP_ROLLBACKS:-3}"
cache_max="${KUBER_BUILD_CACHE_MAX:-10GB}"
archives="${KUBER_ROLLBACK_DIR:-$(cd .. && pwd)}"   # where deploys put before-*.src.tgz
# At least one rollback always stays.
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || { echo "KUBER_KEEP_ROLLBACKS must be 1 or more, got '$keep'" >&2; exit 2; }

failed=0
drop() {  # drop <what> <command...>
  local what="$1"; shift
  if $apply; then
    if "$@" >/dev/null; then echo "  removed $what"; else echo "  could not remove $what" >&2; failed=1; fi
  else
    echo "  would remove $what"
  fi
}

echo "Rollback image tags (newest $keep images kept per repository)"
# A tag is kept when its image is one of the newest $keep in its repository, by build time.
images="$(docker image ls --format '{{.CreatedAt}}|{{.Repository}}|{{.Tag}}|{{.ID}}')"
old_tags="$(printf '%s\n' "$images" \
  | awk -F'|' -v p="$project-" '$3 ~ /^before-/ && (index($2, p) == 1 || index($2, "kuber/") == 1)' \
  | sort -r \
  | awk -F'|' -v keep="$keep" '{ k = $2 FS $4; if (!(k in rank)) rank[k] = ++n[$2]; if (rank[k] > keep) print $2 ":" $3 }')"
# No -f: Docker refuses to remove the last tag of an image a container still uses.
for tag in $old_tags; do drop "image $tag" docker rmi "$tag"; done

old_files() {  # old_files <dir> <pattern>: matching files beyond the newest $keep, by modification time
  local dir="$1" files
  shopt -s nullglob
  files=("$dir"/$2)
  shopt -u nullglob
  ((${#files[@]})) || return 0
  ls -1t -- "${files[@]}" | tail -n +"$((keep + 1))"
}

for spec in "$archives|before-*.src.tgz|Source archives" "$home/backups|before-*.sql.gz|Pre-deploy database dumps"; do
  IFS='|' read -r dir pattern label <<<"$spec"
  echo "$label in $dir (newest $keep kept)"
  if [[ ! -d "$dir" || ! -r "$dir" ]]; then echo "  not found or not readable: check KUBER_HOME and use sudo" >&2; continue; fi
  while IFS= read -r file; do
    [[ -n "$file" ]] && drop "$file" rm -- "$file"
  done < <(old_files "$dir" "$pattern")
done

# The build cache and the daemon are shared with other stacks on the host; a cache is rebuilt on demand.
echo "Build cache (cap $cache_max): now $(docker system df --format '{{.Type}}|{{.Size}}' | awk -F'|' '$1 == "Build Cache" { print $2 }')"
if $apply; then
  docker builder prune --all --force --max-used-space "$cache_max" | tail -n 1
  # Untagged images left by rebuilding this project; images in use stay.
  docker image prune --force --filter "label=com.docker.compose.project=$project" | tail -n 1
else
  echo "  would trim it to $cache_max and remove untagged $project images"
fi
exit "$failed"
