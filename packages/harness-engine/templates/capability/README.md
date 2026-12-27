# Capability package template

Copy this directory to `capabilities/<namespace>/<capability>/` and replace the example behavior. This is an authoring template, not an installed capability. Its example is a small exact-sum function used to demonstrate the contract and fixture format.

| File | Responsibility |
| --- | --- |
| manifest.yaml | Identity, versions, dependencies, execution modes, scope and authority |
| SPEC.md | Observable behavior, invariants, errors and boundaries |
| schemas/ | Input/output JSON Schemas; add event schemas for effectful capabilities |
| tests.yaml | Portable examples and invariant descriptions with independent expected results |
| INSTRUCTIONS.md | LLM task instructions for operating the capability |
| INSTALL.md | Instructions for producing an implementation and integrating existing tools |
| VERIFY.md | Release evidence and review requirements |
| evolution.yaml | Authorized candidate changes, evaluation, activation and rollback envelope |

The manifest is the source for package metadata. The specification defines behavior; schemas define structure; fixtures exercise both. Instructions reference these contracts and cannot redefine them. Record conflicts as specification defects before release.

Use existing kernel operations first. Choose declarative execution when the kernel already supports the required operators, generated implementation for a missing deterministic operator, or an external adapter for another authoritative service. Generation happens in development or an isolated evolution worker. A running platform may generate and evaluate candidates under an enabled envelope, then activate a validated release for subsequent tasks. Runtime tasks pin one eligible release. See the engine specification for the shared interface and activation contract.

The runtime adapter derives tool discovery and skill metadata from the approved manifest. Existing skill front matter remains supported until the adapter is implemented; do not maintain two independently editable manifests for one package.

Version the specification, schemas, fixtures, instructions and generated implementation together. Keep generated source in the repository or a retained build artifact. A replacement implementation must pass the pinned fixtures and integration checks before activation. Model-generated expected outputs require independent review.

For integration boundaries, see [the engine specification](../../SPEC.md). Do not copy platform architecture or progress tables into each package.

Project profiles supply domain rules, data access, validation and deployment configuration.
