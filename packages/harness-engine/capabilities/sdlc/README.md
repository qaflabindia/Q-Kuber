# Autonomous SDLC capability

Project-independent whenwords-style behavior package. The local prototype in ../../src implements the normalized lifecycle and selected coordinator/provider contracts. Production installation and project adapters remain pending.

- manifest.yaml: identity, requirements and artifact bindings.
- SPEC.md and schemas/: operation, lifecycle and data contracts.
- tests.yaml: 19 portable examples with fixed expectations.
- INSTRUCTIONS.md: LLM operating procedure.
- INSTALL.md: generation/integration workflow.
- VERIFY.md: conformance and end-to-end acceptance evidence.

The parent [engine specification](../../SPEC.md) defines module boundaries and project integration. Cases exercise normalized helpers; trusted adapters must establish authentication, check provenance and authority separately.
