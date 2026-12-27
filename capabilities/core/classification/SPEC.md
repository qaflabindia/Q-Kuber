# Core classification contract

Version 0.1.0. This package describes the existing category selector; the full classifier's rule/history/party/LLM pipeline remains in modules/agent/src/classify.ts. The package is not installed through a capability registry yet.

## Operation: category_account

Input: narration string, direction `in` or `out`, and the book's chart (accountId, name, nature). Output: null, or `{accountId, keyword, kind}` identifying a supported outgoing category and exactly one matching chart account. A null result passes control to the existing classifier fallback; it does not itself select suspense or authorize posting.

For outgoing payments, inspect the existing category definitions in declared order. Match keywords case-insensitively with letter boundaries and punctuation-separated words. Apply category exclusions. Select only an account of the declared nature whose name matches the category's account-name pattern. Ambiguous or absent accounts do not produce a selection. Incoming payments return null. Current categories and their vocabulary remain authoritative in the existing source until extracted into a reviewed data pack.

Examples in tests.yaml are JSON-compatible YAML. Their expected outputs are independently stated; a runner calls the existing categoryAccount function. Preserve every fixture input, output and null result across future implementations. Existing classifier and evaluation suites remain required for the full pipeline.

## Evolution boundary

A specialist may improve extraction, clarification and tool guidance within the applicable envelope. Changes to category content require scoped accounting-content review; never relax account validation, control-account party linkage, confidence caps or posting authority. Prompting is not a substitute for the underlying classifier's checks.

## Integration

Reference implementation: modules/agent/src/classify.ts::categoryAccount. Portable fixtures: tests/capability-classification.test.ts. The examples establish selector behavior only. Extraction to content, harness execution, replay/holdout datasets and automatic activation remain CAP-01..04 work.
