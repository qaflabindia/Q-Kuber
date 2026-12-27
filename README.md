# Q-Kuber: a financial agent that proposes, and people who approve

[![Licence: CC BY-NC 4.0](https://img.shields.io/badge/Licence-CC%20BY--NC%204.0-lightgrey.svg)](LICENSE)

Welcome. Q-Kuber is an accounting platform with an AI agent built into it. It is shared by QAF Lab India for scholars and researchers who study accounting systems, AI agents and how to keep them under control.

**Try this first:** start it on your own computer, open the made-up demo company and ask for the trial balance. It takes a few commands and no AI key.

You ask in plain words. The agent prepares a plan that shows the exact entries it would post. Nothing it proposes in chat is posted until a person approves it.

![Q-Kuber answering "Show the trial balance": total debits and credits agree, with the accounts listed beside the answer](docs/images/q-kuber-demo.png)

*A real screen from the demo. The company, Aster Process Systems, and all its figures are made up.*

## What you can do with it

- **Study a complete ledger.** Double-entry books, an event store, and a hash chain that shows if history was changed.
- **Study a governed agent.** See how policies, approval limits and evidence records sit around an AI model.
- **Run experiments.** The demo company gives you sample books, and the core works without an AI key.
- **Read the design.** The [implementation design](docs/Kuber-Implementation-Design.md), the [agent design](docs/Kuber-Agent-Design.md) and the [policies](policies/README.md) are all here.
- **Teach with it.** You may share and adapt the material for non-commercial use, with credit.

## Getting started

### What you need

- A Mac or Linux computer. On Windows, WSL 2 may work.
- [Docker](https://docs.docker.com/get-docker/) with Compose, running, with about 4 GB of memory and 10 GB of disk space free.
- [Node.js](https://nodejs.org) 22.6 or later, Git, OpenSSL and curl.
- Ports 3000, 4222, 5432, 6379 and 8080 free.
- An internet connection for the first build, which downloads public packages and images.

We tested these steps on 27 December 2026 on a Mac with Apple silicon, macOS 26.6.2, Docker 29.6.2, Compose 5.3.1 and Node.js 26.15.1. We have not tested them on Linux or Windows.

### Install

Get the code, using the address from the green **Code** button on this page:

```bash
git clone <address> q-kuber
cd q-kuber
```

Create your own keys and passwords. This is needed once:

```bash
./scripts/secure-setup.sh
```

Build and start Q-Kuber. The first build downloads what it needs and takes several minutes:

```bash
./kuber up -d --build --wait web
```

### First use

Load the made-up demo company, and open it in your browser, already signed in:

```bash
./scripts/setup-demo.sh --sign-in
```

Then try these in the box on the first page:

- `Show the trial balance`
- `Are the books in order?`
- `What if rent goes up 15000 a month`

The first one should answer with total debits and total credits that match, and a difference of ₹0. None of the three posts anything.

To start your own books instead, open <http://localhost:3000>, choose **New here? Create an account**, and use a passkey. There is no password.

To stop Q-Kuber and keep your data:

```bash
./kuber down
```

### Setting up keys

**Keys Q-Kuber makes for you.** The setup step puts them in `~/.kuber`, outside this folder. Never share or commit that folder. If you lose `master.keys`, your encrypted data cannot be read again, so keep a safe copy.

**An AI model key (optional).** Without one, Q-Kuber understands a fixed set of common requests. For open questions, start the agent service. Its first build downloads large Python packages and can take a long time on a slow connection:

```bash
./kuber up -d --build --wait web agent-mw
```

Then sign in as the workspace owner, open **Settings → Admin**, choose your model provider and enter your key. Q-Kuber encrypts it and never shows it in full again. Your provider may charge you, and the questions you ask, with the book data needed to answer them, go to that provider. The [technical guide](docs/Technical-Guide.md) explains the approvals involved.

### Common problems

| What you see | What to do |
| --- | --- |
| `No secrets yet` | Run `./scripts/secure-setup.sh` first. |
| `port is already allocated` | Another program uses one of the ports listed above. Stop it, then try again. |
| `Cannot connect to the Docker daemon` | Start Docker and wait until it is ready. |
| The build stops with "no space left" | Free some disk space in Docker, then run the same command again. |
| The page does not open | Run `./kuber ps`, then `./kuber logs core` to see why. |
| A passkey does not work | Use `http://localhost:3000`, not `127.0.0.1`. |
| `password authentication failed` | The database was made with older keys. Use the `~/.kuber` folder it was made with. |

`./kuber up -d` without a service name starts everything, including a coding sandbox and a local AI model. That needs far more memory, disk space and download time.

## Finding your way around

| Folder | What is in it |
| --- | --- |
| `apps/` | The core service, the web app and the Tally connector |
| `modules/` | Ledger, bank, tax, stock, planning, policy, agent and more |
| `packages/` | Shared parts such as the event store, encryption and sign-in |
| `services/` | The agent service (Python), the coding sandbox and the test reviewer |
| `policies/` | The rules the agent must follow, as readable text |
| `ios/` | The iPhone app |
| `tests/` | Automated tests |
| `docs/` | Designs, requirements and the [technical guide](docs/Technical-Guide.md) |

## Honest limits

- This is research software. It is not certified for production, and it is not accounting, tax or investment advice.
- It is built around Indian accounting, GST and the rupee.
- The scale and speed figures in the technical guide come from single runs, not formal load tests.
- Approval applies to what you ask in chat. Imported bank lines that match strict rules can post on their own, within the limits in [POL-502](policies/POL-502-auto-posting-ingested-transactions.md), for a person to review later.
- The accuracy of AI answers has not been independently measured. Check them on your own data.
- Some designed parts are not built yet. See the [build status](docs/Kuber-Implementation-Design.md#172-build-status).
- Some documents mention records that are not published here.
- 49 of the listed agent skills have no text here, mostly because their licences do not allow it or could not be confirmed. See [the list](agent/skills/licenses/README.md).

## How to cite

> QAF Lab India (2026). *Q-Kuber: a financial agent platform* [Computer software]. Licensed under CC BY-NC 4.0.

GitHub's **Cite this repository** button gives the same details from [CITATION.cff](CITATION.cff). Please also note the commit you used.

## Licence

Copyright © 2026 QAF Lab India.

Q-Kuber is free for non-commercial use under [Creative Commons Attribution-NonCommercial 4.0 International](LICENSE) (CC BY-NC 4.0). You may copy, share and adapt it for non-commercial purposes. When you share it, please:

- credit QAF Lab India;
- link to the [licence](https://creativecommons.org/licenses/by-nc/4.0/);
- say if you made changes.

Research or teaching is not automatically non-commercial: what matters is how the work is used. For commercial use, or if you are unsure, write to [crew@qkuber.com](mailto:crew@qkuber.com).

Other people's work keeps its own licence and is not covered by ours:

- The agent skills in `agent/skills/definitions/`: see [their licences and acknowledgements](agent/skills/licenses/README.md).
- `packages/dream-rsi` is a port of [open-dream-rsi](https://github.com/patrykorwat/open-dream-rsi), Copyright (c) 2026 Patryk Orwat, under the [MIT licence](packages/dream-rsi/LICENSE-open-dream-rsi).
- Installed packages come with their own licences.

## Contact

Questions and corrections are welcome at [crew@qkuber.com](mailto:crew@qkuber.com).
