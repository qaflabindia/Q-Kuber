# SDLC acceptance evidence

1. All portable case IDs execute unchanged; count and input/output digests are recorded.
2. Authoring/evaluation/release adapters enforce scope and credential separation.
3. Candidate changes to CI/tests cannot remove protected acceptance checks or reveal holdouts.
4. Two concurrent candidates are evaluated on the actual merged revisions; stale results cannot release.
5. Worker restart and duplicate messages do not duplicate workspace creation, merge, publication or rollout.
6. Cancellation terminates work within its configured deadline, revokes credentials and rejects late results.
7. The release client verifies signed digests, dependencies, scope and expected incumbent, then produces a receipt.
8. Canary regressions and telemetry loss stop rollout; a verified prior release is restored with schema compatibility.
9. An incompatible migration prevents automatic rollback; financial journals and issued artifacts remain retrievable.
10. One authorized change completes the entire loop without manual stage advancement, and one injected failure restores service within its declared recovery target.

For every check retain input scope, code/contract/oracle versions, test identifiers, results and observed evidence. Existing engine requirements track progress; this checklist supplies acceptance criteria rather than another status table. The package is proposed until its controller and adapters are delivered.
