# Generate or integrate a capability

Give the coding agent the following task after replacing the example specification:

> Read manifest.yaml, SPEC.md, tests.yaml and the referenced schemas. Implement this capability in [LANGUAGE] at [LOCATION], reusing [KERNEL CONTRACT VERSION] and declared tools. Enumerate every fixture by ID before translating tests. Preserve fixture inputs, expected outputs and error codes. Implement missing deterministic operators only; business policy belongs in reviewed content. Run fixtures, invariant checks and platform integration tests. Retain source, usage instructions and a build record containing artifact hashes, implementation commit, toolchain and dependency versions. Report conflicts and uncovered behavior; complete VERIFY.md with actual evidence.

The human or build orchestrator supplies language, location and resolved kernel version. Generate in an isolated workspace with synthetic or explicitly authorized data. A runtime evolution worker uses the same contract under its authorized evolution.yaml envelope. External standards, rules and business judgments require their own source and domain review.

For a declarative capability, validate its data against supported operators and omit a generated implementation. For an existing or external implementation, provide a schema-conforming adapter and conformance evidence. The same behavioral fixtures apply to every implementation mode.

Do not activate a package while its manifest says template or contains unresolved required metadata. Activation uses the platform's release process and does not grant new permissions. Update the consuming project’s requirements register against existing requirement IDs with code, tests, limitations and evidence; do not create another progress tracker.
