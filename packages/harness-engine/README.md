# Modular autonomous SDLC engine

Specification-first architecture with a runnable local prototype, version 0.1.0. Production provider integration remains pending.

The engine is reusable across projects. It receives a project profile, versioned capability contracts and authorized tools; it produces evaluated changes and controlled releases. There are no application-domain imports. The host project supplies domain rules, acceptance oracles, identity mappings and deployment targets through adapters.

The authoring model follows whenwords: behavior specifications, schemas, portable fixtures, generation instructions and verification evidence precede implementation. Harness Open Source informs execution infrastructure, Harness² informs improvement search, and OO-Harness informs strategy inheritance and selection. Their source trees are references and optional providers, not mandatory modules bundled into every project.

## Contents

- [SPEC.md](SPEC.md): engine behavior, module ownership, ports and SDLC state.
- [modules.yaml](modules.yaml): machine-readable module/dependency catalogue.
- [capabilities/sdlc](capabilities/sdlc/README.md): lifecycle contract and 19 portable examples.
- [templates/capability](templates/capability/README.md): reusable specification package template.
- [profiles/example.yaml](profiles/example.yaml): project integration template without domain-specific rules.
- [INSTALL.md](INSTALL.md): instructions for materializing an implementation.

This package is in a monorepo for development convenience. It must be buildable/copyable independently of the host application. Keep host-specific packages and provider bindings outside its core. A provider dependency or framework must not silently become a dependency of every engine module.

## Run the progressive prototype

Core contracts use Node 22.18 or newer. The restricted local evaluation adapter and the complete prototype suite require Node 25. No dependency installation, model key, database or host application is needed.

```sh
node --experimental-strip-types --test tests/*.test.ts
node --experimental-strip-types demo.ts
```

Run these commands from this package directory. `demo.ts --output <path>` retains a machine-readable report at a chosen location. The default report and disposable project are written under the system temporary directory.

The first slice executes all 19 portable SDLC examples. The second adds durable local job records, bounded candidate repair, independent exact-tree checks, signed artifacts and installation pointers. The third demonstrates rejection, repair, activation and regression-triggered restoration on the exact-sum sample project. The complete suite contains 50 tests, including cancellation, expired authority, protected files, stale targets, artifact tampering and interrupted activation recovery.

`modelGenerator` accepts an injected model-completion transport, forwarding abort signals and binding model/prompt provenance. The demonstration supplies deterministic responses; it makes zero live model calls. `src/ports.ts` defines the replacement boundaries. `src/local.ts` provides the prototype adapters and `src/coordinator.ts` composes the lifecycle.

### Interactive coding tool

`codingGenerator` adds a bounded inspect/search/read/edit/check/repair loop behind the existing generator port. It returns a candidate only after a host check passes on that exact tree. The consuming application owns the task and user conversation. Protected files, current authority and the source-export policy constrain the loop; deployment remains the coordinator's separate responsibility. See [the contract and portable cases](capabilities/coding/SPEC.md). Scripted actions and a real container repair test verify control flow. Those generic tests certify control flow. Separate consumer evidence in `requirements/evidence/kuber-live-coding-centres-2026-10-27.json` proves an actual Docker-local model connected to Kuber through generation, repair, signed Git artifacts, independent acceptance, release, centre configuration, dated reporting and rollback. The consumer runtime is documented in `services/coding/README.md`.

### Provider and worker adapters

`providerGenerator` composes provider-neutral generators in primary/fallback order. `apiProvider`
implements the official OpenAI and Anthropic endpoints with host-supplied credentials and a 4096-token
response limit and 20-second transport timeout. Authentication, quota, connection and server failures may trigger fallback; invalid
candidate JSON, cancellation and failed acceptance checks do not. Candidate provenance records the
provider that actually returned the files. Credentials are never part of the candidate source or worker
environment. The coordinator retains its overall deadline and candidate limit. Cost accounting remains
pending. Kuber does not bind this transport to its refactoring workflow: source submission is disabled.

Kuber's consumer pilot is `scripts/harness-classification.ts` in the host repository. It extracts the
existing pure category selector into a disposable baseline, uses a local structural transformation to separate the operator and JSON rules,
and evaluates the candidate against the eight portable examples plus 72 differential regressions.
No Kuber source is submitted to a model. The private oracle stays outside the worker. `ContainerEvaluator` uses a disposable Docker
worker with no network, read-only source/root filesystem, an unprivileged user, resource limits and no
host credentials. Its local artifact activation never edits the installed Kuber classifier or Git checkout.
Production integration requires a reviewed patch and the consumer's complete acceptance suite.

Run from the host repository with Docker available; no provider credentials are needed:

```sh
node --experimental-strip-types scripts/harness-classification.ts --output /tmp/classification-report.json
```

### Current limits

- File-backed records and in-process job leases support a single coordinator process. Distributed transactional storage, cross-process leases and power-loss durability need production adapters.
- The file repository tests exact-tree compare-and-swap; it is not a Git merge queue. The deployment pointer and canary observer are local test adapters, not a service rollout.
- Node permission restrictions are a prototype guard against accidental access, not a complete containment boundary for adversarial generated code. A hardened OS/container runner is required before accepting untrusted live-generated executables.
- Signing keys are synthetic local keys outside candidate workspaces; production keys and deployment identities need managed providers.
- Harness² search, OO specialist routing, scoped learning, package dependency resolution, migrations and provider-level cost/token accounting remain to be implemented. The present generator port does not claim those algorithms.

CI is configured to run the standalone package on Node 25. The consumer's own acceptance suite must run separately before integration.
