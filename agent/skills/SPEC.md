# Skill catalogue and interaction contract

Version 0.1.0. This contract covers imported instruction definitions and local access to them. It does not authorize executable tooling, financial effects or model-provider source submission.

## Import

Discover every `SKILL.md` in an authorized local repository, including nested plugin directories. Hash exact content bytes and retain each source-relative path. Identical content shares one catalogue record; different versions never share an approval solely because their names match. Copy instruction definitions only. Do not execute their contents, setup hooks or installers. Record unresolved supporting files instead of claiming a complete installation. Hold credential-pattern content for review without copying the body. Preserve source commit and upstream provenance.

## Modes

The default is Deny. A settings-authorized person can change a pinned version's mode for one workspace using its current settings revision. Reject concurrent stale updates. A content change does not inherit the previous version's availability.

| Mode | New local instruction-use request |
| --- | --- |
| Deny | Denied, with no grant |
| Approve | Pending until a settings-authorized person approves or denies that request |
| Auto | Approved without that additional instruction-use prompt |

Each grant binds workspace, book, requesting principal, task reference, skill content digest and mode revision; expires in 15 minutes; and is consumable once. Recheck current book access and current settings inside the consumption transaction. Wrong principal/book/digest, changed mode revision, Deny, expired or already-consumed requests fail closed. Revoked membership cannot consume a grant. Updating settings and consuming a grant append their sealed audit events in the same database transaction.

Approval means permission to read the pinned instructions for local use. It grants no new tool, connector, external write, financial approval or source-export authority. Candidate runtime adapters must keep those independent checks. An instruction cannot approve another instruction, widen its scope or change its own mode. Requesting, approving, denying and consuming are explicit recorded transitions, not an inferred approval from elapsed time or a model's recommendation.

## Runtime boundary

The settings API lists/searches the catalogue with pagination and pending approvals; the UI provides Deny/Approve/Auto and per-request Approve once/Deny controls. The local use API verifies the stored instruction digest before consuming a grant and returning content. Quarantined or unknown definitions cannot be enabled or retrieved through this path. Database rows use tenant row-level security.

No imported skill is automatically attached to the copilot prompt. No legacy script or bundled dependency is executed. A compatible local execution adapter and its independent permissions/acceptance tests are required before claiming the underlying integration is operational. `sourceSubmissionAllowed=false` remains part of the Kuber profile; these APIs do not call an LLM provider.

## Verification

Run `bash scripts/test-docker.sh tests/agent-skills.test.ts tests/admin-settings.test.ts` against the test database, then the agent governance/context regressions. Run platform typecheck, web check/build and the requirements-register checks. Count every source definition, verify every distributed body against its digest, and test default Deny, explicit approval/denial, Auto, expiry, single-use, changed revision/content, wrong requester/book and cross-tenant reads. Retain import provenance, test results and deployment evidence without credentials.
