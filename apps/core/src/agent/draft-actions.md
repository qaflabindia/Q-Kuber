# Drafts Q-Kuber may prepare for a person to approve

This file is read at runtime. Each action below is a request Q-Kuber may send to its own API, as the
person and in their book, through `kuber_prepare_draft`. Every action here only creates or edits a
draft, or puts a draft up for approval. None of them approves, posts or pays anything: a person with
the authority does that in Q-Kuber. To let Q-Kuber prepare a new kind of draft, add it here (a System
Owner approves the change); nothing else needs coding.

Format: one action per line, `- id: METHOD path — what it does`. `{tenant}` and `{book}` are filled
in; `:id` is the draft's id from an earlier action.

## Budgets
- budget-version: POST /v1/tenants/{tenant}/books/{book}/budgets/versions — start a draft budget, forecast or scenario for a fiscal year (kind, name, fiscalYearFrom, fiscalYearTo, assumptions)
- budget-lines: POST /v1/tenants/{tenant}/books/{book}/budgets/versions/:id/lines — set the draft's monthly lines (accountId, month YYYY-MM, amount in paise, driver, owner); replaces the lines
- budget-submit: POST /v1/tenants/{tenant}/books/{book}/budgets/versions/:id/submit — put the finished draft up for approval by someone who approves budgets
- budget-withdraw: POST /v1/tenants/{tenant}/books/{book}/budgets/versions/:id/withdraw — take a version you prepared or submitted back to draft before anyone decides it (reason); use it when the submitted figures are wrong or replaced

## How to use them
1. Work the figures out first from Q-Kuber's data (the skill runtime), and check them.
2. Read the shape the action needs from `kuber_api_routes` and the existing data (for example the
   accounts), then send the action with `kuber_prepare_draft`.
3. Tell the person what is waiting, for whom, and that nothing is approved until they (or the
   approver) approve it in Q-Kuber.
