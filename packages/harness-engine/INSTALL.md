# Materialize the engine

Implement SPEC.md and the referenced capability specifications in [LANGUAGE] at [LOCATION]. Start with contracts and the durable coordinator. Bind [PROJECT PROFILE] through the declared ports. Reuse existing provider services before writing adapters or operators. Generate tests from each pinned tests.yaml, preserve expected values and counts, and add real port conformance and recovery tests. Retain source, dependency locks, build digests and acceptance records. Report unimplemented modules and unsupported adapters explicitly.

Build the engine without host-application imports. A project profile and its domain validators remain outside the engine. Do not bundle reference repositories as runtime dependencies unless a provider integration explicitly requires and pins them. Validate modules separately, then one complete autonomous job and one rollback/recovery scenario through the assembled system.

A local TypeScript prototype is retained in src/ with standalone tests and demo.ts. Use its port interfaces and portable cases as the starting point for an alternative implementation; the README lists its unimplemented production requirements.
