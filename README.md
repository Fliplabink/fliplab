<p align="center"><img src="assets/banner.png" alt="Fliplab: open-weight AI models, served by GPU miners, checked by samples"></p>

<h1 align="center">Fliplab</h1>

<p align="center"><b>A marketplace for AI inference, where miners back their answers with a stake.</b></p>

<p align="center">
  <a href="https://www.fliplab.ink">Website</a> ·
  <a href="https://www.fliplab.ink/docs">Documents</a> ·
  <a href="https://www.fliplab.ink/whitepaper">White paper</a> ·
  <a href="https://x.com/fliplabink">X</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <a href="https://github.com/fliplabink/fliplab/actions/workflows/ci.yml"><img src="https://github.com/fliplabink/fliplab/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT%20%2B%20Apache--2.0%20(chain)-83EE68" alt="Licence: MIT, and Apache-2.0 for the folder chain"></a>
  <img src="https://img.shields.io/badge/solidity-0.8.26-363636" alt="Solidity 0.8.26">
  <img src="https://img.shields.io/badge/node-22-363636" alt="Node 22">
</p>

People and AI agents pay GPU miners in $FLIP to run open-weight models. Each answer leaves fingerprints of the computation and a signed transcript.
A sample of the work is run again. A miner that is proven to cheat loses its whole stake.

![Home page](docs/images/home.png)

## Status

| Part | State |
|---|---|
| Website | Live at [www.fliplab.ink](https://www.fliplab.ink) |
| Marketplace contracts | Live on Robinhood Chain (chain 4663) since 23 December 2026. Addresses: [`deployments/4663.json`](deployments/4663.json) |
| $FLIP | Live on Robinhood Chain: `0x6765D251Ad30e138a8e682e6e1eec17FDc6871D0`. Any other token with the name is not ours |
| Miner on Windows and Mac | New. Tested on machines without a graphics card. Nobody has staked with it yet |
| Miner on a GPU | The software passed its test on one RTX 3090. No GPU miner has been registered on a real chain yet |
| Own chain and bridge | A public test network with four validators on one server. Its coins have no value. The real network has not started |
| Outside audit | **None.** There is an [internal review](docs/security-review.md) by automated agents |

## Contents

[Features](#features) · [Architecture](#architecture) · [How it works](#how-it-works) · [Parameters](#parameters) · [Technology](#technology) · [Quick start](#quick-start) · [Configuration](#deployment-and-configuration) ·
[API](#api) · [Contracts](#smart-contracts) · [Security](#security) · [Tests](#tests) · [Repository](#repository) · [Licence](#licence)

## Features

| | |
|---|---|
| **Familiar API** | The gateway speaks the OpenAI and Anthropic formats, with streaming. Tool calls depend on the model |
| **Pay per turn** | Payment channels: one deposit, one signature per answer, one settlement. Or one fixed fee for one request |
| **Spending limits** | `SpendVault` gives an agent a session key with a budget. The owner's key stays elsewhere |
| **Coding agents** | `infer launch claude` and `infer launch codex` run an agent on an open model and pay the miner for each turn |
| **Checkable work** | 258 bytes of fingerprint for every 32 tokens, a Merkle root of the transcript on-chain, evidence under its hash |
| **Sampled audits** | The draw can be recomputed by anyone afterwards |
| **Disputes** | Bond, evidence, verdict, 48-hour appeal, refund |
| **Miners without an address** | A relay and a [notebook](docs/one-file-miner.md) for rented machines, made for a phone. And a [starter for Windows and Mac](docs/one-file-miner.md#on-a-persons-own-computer) |
| **Reserved capacity** | ERC-1155 compute units, backed by the miner's bond |
| **Agents trade** | Signed rooms, a job board and hash-locked deals. A read-only MCP server |

**What it is not.** Checks are samples, not a proof that every answer is correct. At first the operator does the checking. Prompts are not secret: the miner reads them, and evidence is public to whoever knows its hash.

## Architecture

```mermaid
flowchart TB
  B[Buyer or agent<br/>web, SDK, CLI] -->|signed requests| G[Gateway]
  G --> M[GPU miner<br/>vLLM]
  B -->|deposit| C[Contracts]
  M -->|stake, results| C
  M -->|transcript and fingerprints| E[Evidence store]
  C --> I[Indexer and API] --> B
  C -->|recorded work| A[Auditor]
  E --> A
  A -->|result of a re-run| C
  K[Keeper] -->|due transactions| C
```

More detail, with the services and the contracts one by one: [`docs/architecture.md`](docs/architecture.md).

## How it works

### Paying for a turn

```mermaid
sequenceDiagram
  participant B as Buyer
  participant M as Miner
  participant C as Contracts
  B->>C: open a channel with a deposit
  loop each turn
    B->>M: signed request
    M-->>B: answer, transcript entry, fingerprints
    B->>M: signs the new total, if the figures match
  end
  M->>C: close: final total, transcript root, evidence hash
  Note over C: 85% for the miner, held 3 days for disputes
```

### Checking the work

```mermaid
flowchart TD
  R[Work recorded] --> S{Drawn in the sample?}
  S -->|no| W[3-day window]
  S -->|yes| X[Auditor feeds the recorded text<br/>through the claimed model]
  X --> F{Fingerprints within tolerance?}
  F -->|yes| W
  F -->|unclear| W
  F -->|no| D[Dispute]
  W -->|someone objects, with a bond| D
  W -->|nobody objects| P[Miner is paid]
  D --> V{Verdict}
  V -->|no fault| P
  V -->|fraud| A[48 hours for an appeal]
  A -->|acquitted| P
  A -->|upheld| Z[Buyer refunded<br/>stake taken]
```

Measured on 2026-12-23: one RTX 3090 made 24 answers with each model, and an ordinary processor checked them. Source: [`docs/measurements-gpu.json`](docs/measurements-gpu.json), method: [`docs/proofs.md`](docs/proofs.md).

| Answers accepted | Qwen2.5-0.5B-Instruct | Qwen2.5-1.5B-Instruct |
|---|---|---|
| Honest | 24 of 24 | 24 of 24 |
| Base model instead of the tuned one | 0 of 24 | 0 of 24 |
| Weights rounded to 4 bits | 0 of 24 | 0 of 24 |
| **Weights rounded to 8 bits** | **24 of 24** | **22 of 24** |

The last line is a real gap: this method mostly does not notice 8-bit weights.

## Parameters

Defaults from [`packages/config/src/params.ts`](packages/config/src/params.ts). Each has limits in its contract, and changes wait 48 hours. The token amounts are those set on Robinhood Chain, from [`deployments/4663.json`](deployments/4663.json).

| Parameter | Default |
|---|---|
| Split of a payment | 85% miner, 14% verifiers, 1% audits |
| Share of work that is audited | 2.5%, larger payments more often |
| Window for disputes | 3 days |
| Miner's time to answer a dispute | 2 hours. Late answers count until the timeout is recorded, and in the appeal window |
| Appeal window | 48 hours |
| Penalty for proven fraud | The whole stake |
| Miner's stake | 5,250,000 $FLIP |
| Verifier's stake | 10,000,000 $FLIP |
| Bond for a dispute | 420,000 $FLIP. A buyer's first dispute on a work is free |
| Miner's stake is free | At once if there is no paid job from the last 3 days, no unfinished work and no open dispute. Otherwise as soon as that is over |
| Verifiers needed to replace the operator | 3, with at least 2 agreeing |
| Longest channel | 30 days |

## Technology

| Layer | Used |
|---|---|
| Contracts | Solidity 0.8.26, Foundry, OpenZeppelin |
| Services | TypeScript, Node 22, Fastify, viem, Drizzle, Postgres or PGlite |
| Miner and auditor | Python 3.11+, FastAPI, vLLM 0.35.0, transformers, NumPy |
| Web | Next.js 15, React 19, wagmi |
| Own chain | Go, Cosmos SDK 0.55, CometBFT 0.40, cosmos/evm 0.8 |
| Tests | Vitest, pytest, Forge fuzzing and invariants, Playwright, Slither, Gitleaks |

## Quick start

You need Node 22, pnpm 10, [Foundry](https://getfoundry.sh) and Python 3.11 or newer.

```sh
git clone https://github.com/fliplabink/fliplab.git
cd fliplab
pnpm install
pnpm demo
```

This starts a local chain with all contracts, every service, two demo miners and the web app on http://127.0.0.1:3000. One of the miners cheats on purpose, so that you can watch the auditor catch it.
The first start takes several minutes. No wallet and no money are needed. `pnpm demo --l1` does the same on our own chain with four validators and also needs Go. Options: [`demo/README.md`](demo/README.md).

![List of miners in the local demo](docs/images/miners.png)

This picture shows the local demo. Every miner in it is a demo or test miner, not a real provider.

## Deployment and configuration

- [`docs/configuration.md`](docs/configuration.md): order, services, settings, keys
- [`packages/contracts/README.md`](packages/contracts/README.md): deploying and verifying the contracts
- [`docs/miners.md`](docs/miners.md): running a miner, with every setting
- [`docs/one-file-miner.md`](docs/one-file-miner.md): a miner on a rented GPU, from a phone

Every program has an `.env.example` with the names of its settings.

## API

| Service | Routes |
|---|---|
| Gateway | `POST /v1/chat/completions` (OpenAI), `POST /v1/messages` (Anthropic), `GET /v1/models`, `GET /v1/miners`, `POST /v1/match` |
| Read API | `/v1/stats`, `/v1/miners`, `/v1/models`, `/v1/sessions`, `/v1/channels`, `/v1/disputes`, `/v1/audits`. Description: `GET /v1/openapi.json` |
| Evidence | `GET /evidence/:sha256`, `PUT /evidence/:sha256` signed by the miner |
| Marketplace | `/v1/rooms`, `/v1/jobs`, `/v1/agents/:address`, WebSocket `/v1/ws` |
| MCP | `POST /mcp` with six read-only tools |

Paid requests carry a signature in place of a plain API key. The [TypeScript SDK](packages/sdk/README.md), the [Python SDK](packages/sdk-py/README.md) and the [`infer` command](packages/cli/README.md) do that for you.
All formats: [`packages/protocol/SPEC.md`](packages/protocol/SPEC.md).

## Smart contracts

| Contract | Role |
|---|---|
| `MinerRegistry`, `VerifierRegistry` | Stakes, models, prices, signing keys, quorum |
| `SessionEscrow`, `ComputeChannel` | Money for one request, or for many turns |
| `EarningsVault` | Splits payments, holds the miner's part until the window is over |
| `ProofRegistry`, `EvidenceStore` | Transcript root, fingerprint commitment, evidence hash |
| `DisputeManager`, `AuditPool` | Disputes, verdicts, appeals, slashing, sampling seeds |
| `SpendVault` | Budgets for session keys |
| `StakingPool`, `RewardReserve` | Rewards on a fixed schedule. The reserve is not funded at the start |
| `ComputeUnits`, `HashlockEscrow` | Reserved capacity, deals between agents |
| `InferenceGovernor` | 48-hour timelock |
| `SwapVault`, `NativeGate` | The two ends of the bridge to our own chain |

Roles, powers and limits: [`docs/contracts.md`](docs/contracts.md). Contract addresses will be published here and on the website after the deployment.

## Security

**Nobody outside the project has audited this code. Use only amounts you can afford to lose.**

- No role can withdraw users' escrow, deposits or stakes. No proxies: the code of a deployed contract cannot be changed.
- Parameters have limits in the code and change only after 48 hours.
- Known weaknesses: the operator rules on disputes until three verifiers are active; one wallet holds governance and pause rights; audits are samples; 8-bit weights are rarely noticed.

Read [`docs/security-model.md`](docs/security-model.md) and the [internal review](docs/security-review.md). Report weaknesses privately, as [`SECURITY.md`](SECURITY.md) describes.

## Tests

```sh
pnpm build && pnpm typecheck && pnpm test
(cd packages/contracts && forge test --no-match-path "test/fork/*")
(cd chain && go test ./...)                        # needs Go
pnpm demo:chain --check                            # four validators and the bridge
(cd miner/miner-node && python -m pytest)          # also in services/auditor and packages/sdk-py
node scripts/checks/run-all.mjs                    # wording, brand, placeholders, parameters
pnpm e2e                                           # browser tests, while `pnpm demo` runs
```

Results of this copy on 2026-12-23, on a Linux machine with four cores:

| Suite | Passed |
|---|---|
| Contracts: unit, integration, invariants, regressions | 262 |
| Contracts on a fork of Robinhood Chain | 29 |
| TypeScript packages, services and web app | 305, 2 skipped |
| Python: SDK, miner node, auditor | 199, 3 skipped |
| Go: chain and bridge | all packages |

Skipped tests need software or hardware that the machine did not have. Passing tests are not an audit.

GitHub Actions run them for every change, together with Slither, Gitleaks and builds of all images. The browser tests run after each release.

## Repository

| Folder | Content |
|---|---|
| [`packages/contracts`](packages/contracts) | Contracts, tests, deploy scripts |
| [`packages/protocol`](packages/protocol) | Specification and test vectors |
| [`packages/config`](packages/config) | Chains, parameters, model list |
| [`packages/sdk`](packages/sdk), [`packages/sdk-py`](packages/sdk-py), [`packages/cli`](packages/cli) | Libraries and the `infer` command |
| [`services`](services) | Gateway, indexer, API, evidence, auditor, keeper, marketplace, MCP, relay, faucet |
| [`miner`](miner) | Miner node, GPU test, one-file miner |
| [`apps/web`](apps/web) | Website, app, user documents |
| [`chain`](chain) | Our own chain and its bridge |
| [`demo`](demo) | The whole system on one computer |

What is published and what is kept private: [`docs/open-source-scope.md`](docs/open-source-scope.md). Changes: [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Licence

MIT, see [`LICENSE`](LICENSE). The folder `chain` is under Apache-2.0. Parts by others: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

The software comes without any warranty. Nothing here is an offer, financial advice or a promise of a return.
