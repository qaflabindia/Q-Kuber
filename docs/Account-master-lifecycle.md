# Account master, centres, and history

## Posting contract

- Every account is either a posting account or a non-posting reporting group. Groups can nest under the same account nature and roll up period movement or closing balance. The Record screen offers posting accounts only.
- Expense accounts default to requiring a cost centre; income accounts default to requiring a profit centre. Owners can require either or both centre dimensions on any posting account, including selected asset and liability accounts. Those choices are stored as the account's `requiredDims`.
- A required dimension must be present on each new journal line. The GL checks the requirement at commit. The centre boundary then checks the canonical dimension key, that the centre exists, and that it is active on the journal date. The Record screen filters its options to centres active on the posting date and marks required selectors.
- Centre requirements can only be enabled after the matching centre component has been released. The master-data form rejects a requirement it cannot validate.

## SCD and CDC contract

- Account creation, account-control changes, and managed-centre revisions are append-only GL events. Reporting consumes those events transactionally and idempotently; rebuilding the projection replays the same change stream.
- `reporting.account_versions` retains immutable account snapshots keyed by GL stream version, event ID, and event time. Existing accounts receive a baseline snapshot when this migration is applied; future account changes append versions.
- Posting a new account or group does not edit, relabel, or recalculate prior journal lines. Journal lines retain the dimensions recorded when posted.
- Mandatory-dimension changes apply to later commands. They do not backfill or reject earlier journal lines during replay.
- A statement taxonomy mapping cannot be changed after an account has appeared in a posted journal. This prevents a master-data edit from silently moving historical balances between statement lines. Create a new account and make any desired reclassification in an explicitly dated journal instead.
- Centre changes retain their prior event revisions. Configuration already rejects date changes that would make a centre assignment on a posted line invalid.

These rules keep the immutable ledger as the source of truth and treat account and centre projections as rebuildable CDC read models.
