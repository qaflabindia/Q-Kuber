#!/bin/sh
# Install the secret guard as pre-commit and pre-push hooks in a repository (default: this one).
# Copies the guard to ~/.config/git/secret-guard.py so every repo on this Mac uses one copy.
# An existing hook is kept and still runs first.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=${1:-$(git rev-parse --show-toplevel)}
mkdir -p "$HOME/.config/git" && cp "$here/secret-guard.py" "$HOME/.config/git/secret-guard.py" && chmod 755 "$HOME/.config/git/secret-guard.py"
hooks="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)/hooks"
custom=$(git -C "$repo" config --get core.hooksPath || true)
[ -n "$custom" ] && hooks="$custom"
mkdir -p "$hooks"
for h in pre-commit pre-push; do
  f="$hooks/$h"
  if [ -f "$f" ] && ! grep -q secret-guard "$f"; then mv "$f" "$f.local"; fi
  if [ "$h" = pre-push ]; then
    cat > "$f" <<'HOOK'
#!/bin/sh
# secret-guard (installed by scripts/git-hooks/install.sh in the Kuber platform repo)
input=$(cat)
if [ -x "$0.local" ]; then printf '%s\n' "$input" | "$0.local" "$@" || exit $?; fi
printf '%s\n' "$input" | python3 "$HOME/.config/git/secret-guard.py" --push
HOOK
  else
    cat > "$f" <<'HOOK'
#!/bin/sh
# secret-guard (installed by scripts/git-hooks/install.sh in the Kuber platform repo)
if [ -x "$0.local" ]; then "$0.local" "$@" || exit $?; fi
exec python3 "$HOME/.config/git/secret-guard.py" --staged
HOOK
  fi
  chmod 755 "$f"
done
echo "secret guard installed in $hooks"
