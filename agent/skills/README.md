# Kuber skill catalogue

[SPEC.md](SPEC.md) owns import and interaction behavior; delivery status stays in the requirements register.

Imported from the local Agent-skill backup: 1,106 source definitions, 1,030 distinct content versions and 76 identical duplicate copies. `catalogue.json` pins the source commit, source aliases and SHA-256 content digests. Forty-nine definitions are listed as quarantined and their instruction bodies are not distributed: ten with credential-like text, seven proprietary, 31 with no licence found and one under AGPL-3.0. See [licenses/README.md](licenses/README.md). Secret files and executable/supporting assets have not been copied.

Manage availability at **Workspace settings → Agent skills** (`/settings/skills`). New imports default to **Deny**. Each workspace controls each pinned version independently:

- **Deny:** no use grant.
- **Approve:** a scoped request waits for a settings-authorized person's Approve once/Deny decision.
- **Auto:** the same scoped request can proceed without that additional instruction-use prompt.

Grants bind workspace, book, requester, task reference, content digest and settings revision; expire after 15 minutes; and are consumed once. Changing the mode/revision invalidates outstanding grants. Settings and use transitions are audited in the sealed identity stream. Existing access and financial approval controls still apply. Auto does not install dependencies, execute commands, grant financial authority or permit source submission to a model.

The API currently serves approved instructions for local use. The imported Claude skills are not automatically compatible with Kuber's tools: relative supporting files remain in the source repository, external credentials/connectors need their own setup, and no legacy hooks or tools execute merely because a definition is present. Copilot and durable-task runtime binding need an approved adapter. This is a library and interaction-control implementation, not a claim that all imported integrations are operational.

Reimport from an authorized local repository with:

```sh
python3 scripts/import-skills.py --source /path/to/Agent-skill
```

The importer never executes skill instructions or dependency installers. Import new versions as new pinned definitions; do not silently transfer an old version's grant to changed content. Source instructions are data until the selected skill is explicitly authorized for a task.
