#!/bin/sh
# Start as root only long enough to copy secrets into a private tmpfs owned by the runtime user,
# then drop privileges. Mounted files keep the host's owner and 0600 mode, which a non-root user
# inside the container may not be able to read.
set -eu
if [ "$(id -u)" = "0" ]; then
  install -d -o node -g node -m 700 /run/kuber
  install -o node -g node -m 600 /kuber/master.keys /run/kuber/master.keys
  install -o node -g node -m 600 /certs/server.key /run/kuber/server.key
  # INT-ANCHOR-01: the ledger client key (docker-compose.ledger.yml mounts it root-owned at /fabric).
  if [ -f /fabric/client/key.pem ]; then
    install -o node -g node -m 600 /fabric/client/key.pem /run/kuber/fabric-client.key
  fi
  # AGT-40 work memory: the engine's configuration (database URL, keys) and token, when provisioned.
  if [ -f /kuber/memory/engine.json ] && [ -f /kuber/memory/workload.token ]; then
    install -d -o node -g node -m 700 /run/kuber/memory
    install -o node -g node -m 600 /kuber/memory/engine.json /run/kuber/memory/engine.json
    install -o node -g node -m 600 /kuber/memory/workload.token /run/kuber/memory/workload.token
  fi
  # AGT-22: the review runner's queue is writable by core and closed to everyone else.
  if [ -d /review-queue ]; then chown node:node /review-queue && chmod 770 /review-queue; fi
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
