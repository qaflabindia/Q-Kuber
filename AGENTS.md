# Live LLM test consent

Do not run a live LLM test, inference probe, provider smoke test or optimizer without checking with the user and receiving explicit approval for that run. This covers paid providers and the Docker-local model. Credentials, processing approval and earlier approvals do not authorize a new test run.

Use deterministic fixtures and mocks by default. Do not set `KUBER_LIVE_LLM_APPROVED=1` unless the user has approved that specific live run. Existing logs and health endpoints can be inspected without inference. Ordinary user-initiated application requests are separate from development tests.

Report observed billing failures promptly; do not infer an exact remaining balance from them. Never print credentials or submit private source to an external provider.
