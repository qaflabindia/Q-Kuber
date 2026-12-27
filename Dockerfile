# Core service image. Runs TypeScript directly with tsx; a compiled build step can replace this later.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/eventstore/package.json packages/eventstore/
COPY packages/bus/package.json packages/bus/
COPY packages/crypto/package.json packages/crypto/
COPY packages/auth/package.json packages/auth/
COPY packages/dream-rsi/package.json packages/dream-rsi/
COPY packages/anchor/package.json packages/anchor/
COPY packages/workspaces/package.json packages/workspaces/
COPY modules/gl/package.json modules/gl/
COPY modules/bank/package.json modules/bank/
COPY modules/subledger/package.json modules/subledger/
COPY modules/tax/package.json modules/tax/
COPY modules/assets/package.json modules/assets/
COPY modules/cash/package.json modules/cash/
COPY modules/compute/package.json modules/compute/
COPY modules/planning/package.json modules/planning/
COPY modules/stock/package.json modules/stock/
COPY modules/funds/package.json modules/funds/
COPY modules/loans/package.json modules/loans/
COPY modules/investments/package.json modules/investments/
COPY modules/purchasing/package.json modules/purchasing/
COPY modules/sales/package.json modules/sales/
COPY modules/valuation/package.json modules/valuation/
COPY modules/rates/package.json modules/rates/
COPY modules/close/package.json modules/close/
COPY modules/migration/package.json modules/migration/
COPY packages/harness-engine/package.json packages/harness-engine/
COPY modules/policy/package.json modules/policy/
COPY modules/channels/package.json modules/channels/
COPY modules/agent/package.json modules/agent/
COPY modules/reporting/package.json modules/reporting/
COPY modules/ops/package.json modules/ops/
COPY modules/evidence/package.json modules/evidence/
COPY modules/identity/package.json modules/identity/
COPY modules/consolidation/package.json modules/consolidation/
COPY apps/core/package.json apps/core/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

# AGT-40 work memory: the Agent Memory Core engine, built only when its source is given as the
# "amc" build context (KUBER_AMC_SRC); otherwise /out stays empty and work memory is off.
FROM rust:1.100.0-slim-bookworm AS memory-engine
COPY --from=amc . /src
RUN mkdir -p /out && if [ -f /src/rust/Cargo.toml ]; then \
      cargo build --release --locked --manifest-path /src/rust/Cargo.toml && cp /src/rust/target/release/memories-engine /out/; \
    fi

FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3-docx python3-reportlab python3-pil fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=8080 POLICY_DIR=/app/policies
COPY --from=deps /app /app
COPY --from=memory-engine /out/ /opt/memory-engine/
COPY . .
# The operator/test image can opt into PostgreSQL client utilities without
# putting backup/restore binaries into the core runtime image.
ARG INSTALL_PG_CLIENT=false
RUN if [ "$INSTALL_PG_CLIENT" = "true" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends ca-certificates curl gnupg && \
      install -d -m 0755 /etc/apt/keyrings && \
      curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /etc/apt/keyrings/postgresql.gpg && \
      echo "deb [signed-by=/etc/apt/keyrings/postgresql.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list && \
      apt-get update && \
      apt-get install -y --no-install-recommends postgresql-client-16 && \
      rm -f /etc/apt/sources.list.d/pgdg.list /etc/apt/keyrings/postgresql.gpg && \
      rm -rf /var/lib/apt/lists/*; \
    fi
# Host file modes (a 0600 checkout) must not decide what the runtime user can read: code is
# read-only for everyone, writable by no one at runtime.
RUN chmod -R a+rX,go-w /app
# Starts as root to copy secrets into /run/kuber (tmpfs) owned by node, then drops to node.
ENTRYPOINT ["sh", "/app/deploy/core-entrypoint.sh"]
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s CMD node -e "fetch((process.env.TLS_CERT_FILE?'https':'http')+'://localhost:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "apps/core/src/main.ts"]
