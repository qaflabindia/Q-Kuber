# Interactive coding runtime

The consuming application remains the user-facing agent and task owner. This runtime is its development tool, not a separate conversational agent. It implements an iterative inspection, edit, check and repair session behind the SDLC generator port. It does not install code or configure financial authority.

Inputs: a frozen behavior specification, candidate baseline, exact writable paths, bounded step/file/context budgets, current authority callback, model transport and isolated check adapter. Private evaluator oracles and deployment credentials never enter the baseline or model context.

The model returns one JSON action per step: `list`, `read`, literal `search`, `write`, `check` or `finish`. Unsupported tools and extra fields are rejected. Only exact approved paths may change. Public tests and existing source may be inspected; private holdouts are outside this tool workspace. Command text is not accepted: the host check adapter binds the approved build/test commands to an isolated runner. Production terminal support requires a separately authorized sandbox command adapter.

A check runs against a copied candidate and records its exact tree. A later edit invalidates passing results. `finish` returns a candidate only after a successful check of the current tree. The coordinator must still run independent acceptance, review, artifact and release gates. A coding session cannot approve itself, alter the immutable specification or activate a release.

Recheck authority before model use and tool use. Honour cancellation and bound every session. When source export is forbidden, reject a remote transport before any completion request. Host adapters own trustworthy transport classification, wall-clock deadlines and command isolation; an untrusted candidate never supplies these adapters.

Portable fixture sequences in `tests.yaml` exercise the same tool contract. Scripted model actions prove control flow, not the quality or availability of a live coding model. Kuber's live coding-executor connection and production repository/release adapters remain incomplete.
