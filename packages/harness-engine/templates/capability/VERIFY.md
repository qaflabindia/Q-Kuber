# Capability release verification

Record results and links, rather than marking completion from a narrative assertion.

| Check | Required evidence |
| --- | --- |
| Contract complete | Consistent manifest/specification/schemas; resolved defaults, units, boundaries, errors and authority |
| Fixture integrity | Pinned digest, schema validation, unique case IDs and expected case count; every case executed unchanged |
| Correctness | Independently reviewed expected outputs, boundary/error coverage and property results |
| LLM behavior | Evidence-grounded extraction/drafting; missing facts, conflicting instructions, malformed tools and model outage scenarios |
| Effects | Permissions, duplicate/retry, concurrent change, stale approval and recovery cases for declared effects |
| Isolation | Cross-tenant/entity denial across tools, storage, exports, lineage and model retrieval where applicable |
| Provenance | Specification/schema/fixture/instruction/content hashes; model/prompt version when used; source commit and toolchain |
| Runtime artifact | Retained generated source/build digest or declarative pack digest, exact dependency lockfile and compatibility results |
| Evolution and inheritance | Pinned parent lineage, allowed-seam checks, sibling regressions, isolated probe, holdout separation, stale-incumbent rejection and authorized activation |
| Rollback/replay | Previous release remains usable; pinned historical run reproduces its deterministic results |
| SDLC delivery | Protected pipeline and exact merge revision; retained signed artifact; install receipt; cancellation/late-output and migration-compatibility evidence |
| Review | Named domain, engineering and operational reviewers appropriate to the capability; supported scope and exclusions |

Pure functions do not need payment tests. An effectful workflow does. List each inapplicable check with a reason and reviewer. Passing a language implementation does not certify legal/accounting content or the LLM's untested interpretations.

The exact-sum example supplies eight portable cases. They are illustrative coverage, not sufficient release evidence for another capability. Release status remains template until replaced and reviewed.
