# Architecture

[Back to the README](../README.md) · [Contracts](contracts.md) · [How work is checked](proofs.md) · [Security model](security-model.md)

## The parts

```mermaid
flowchart TB
  subgraph clients [Buyers]
    WEB[Web app]
    CLI[infer command]
    SDK[TypeScript and Python SDKs]
  end
  subgraph offchain [Services anyone can host]
    GW[Gateway<br/>catalogue, OpenAI and Anthropic routes]
    RL[Relay<br/>miners without an address]
    EV[Evidence store<br/>files named by SHA-256]
    IX[Indexer] --> DB[(Postgres or PGlite)]
    DB --> API[Read API]
    DB --> KP[Keeper<br/>due transactions, reward roots]
    AU[Auditor<br/>samples and re-runs]
    MK[Marketplace<br/>signed rooms, jobs, deals]
    MCP[MCP server<br/>read-only]
  end
  M[Miner node<br/>vLLM, transformers or reference runtime]
  subgraph chain [Contracts on an EVM chain]
    REG[MinerRegistry, VerifierRegistry]
    WORK[SessionEscrow, ComputeChannel, ComputeUnits]
    PRF[ProofRegistry, EvidenceStore]
    PAY[EarningsVault, AuditPool]
    DSP[DisputeManager]
    GOV[InferenceGovernor]
  end
  clients --> GW --> M
  GW --> RL --> M
  clients -->|deposits, signed totals| WORK
  M -->|stake| REG
  M -->|root, hashes| WORK
  M -->|transcript, fingerprints| EV
  WORK --> PRF
  WORK --> PAY
  AU --> EV
  AU -->|results, verdicts| DSP
  DSP -->|slash| REG
  DSP -->|freeze, refund| PAY
  chain --> IX
  API --> clients
  API --> MCP
  KP --> chain
  GOV -->|parameters inside fixed limits| chain
```

The gateway, API and relay are conveniences. A buyer can open a channel on-chain and talk to a miner directly. None of the services holds a buyer's key or funds.

## A paid turn in a channel

```mermaid
sequenceDiagram
  participant B as Buyer
  participant C as ComputeChannel
  participant M as Miner
  participant E as Evidence store
  B->>C: openChannel (deposit, prices, model hash)
  loop each turn
    B->>M: request, signed, with the signed total of all earlier turns
    M->>M: run the model, fingerprint every 32 tokens
    M-->>B: answer, transcript entry, fingerprints, next state
    B->>B: recompute hashes, leaf, root and cost
    B->>M: sign the next state only if they match
  end
  M->>E: upload the evidence bundle
  B->>M: ask to close
  M->>C: closeCooperative (both signatures)
  C->>C: record the proof, pay into EarningsVault
```

At most one turn is unpaid at any time. If the other side disappears, either side can close alone with the last signed total. A challenge period of 24 hours lets the other show a higher one.
A session (`SessionEscrow`) is the simple form: one fixed fee for one request, with a refund after the deadline.

## From an audit to a verdict

```mermaid
stateDiagram-v2
  [*] --> Recorded: work settled, payment held 3 days
  Recorded --> Sampled: drawn by the epoch's seed
  Recorded --> Disputed: buyer or anyone with a bond
  Sampled --> Recorded: fingerprints agree
  Sampled --> Disputed: audit failed
  Disputed --> Ruled: evidence checked by operator or quorum
  Disputed --> Ruled: miner stays silent
  Ruled --> Cleared: no fault, challenger loses the bond
  Ruled --> Appeal: fraud found, 48 hours
  Appeal --> Cleared: acquitted
  Appeal --> Slashed: buyer refunded, stake taken
  Recorded --> Paid: window over
  Cleared --> Paid
  Slashed --> [*]
  Paid --> [*]
```

This picture leaves out some paths, such as bisection of long transcripts, a halt of all verdicts and the 14-day limit. The contracts and [`packages/contracts/README.md`](../packages/contracts/README.md) have them.

## Our own chain

`chain` holds a second stage that is built and tested, but has not started as a real network. It is a Cosmos SDK chain with an EVM. The same contracts are in its first block.
`SwapVault` on Robinhood Chain and `NativeGate` on the own chain form a bridge: ten tokens are one coin, and more than two thirds of the validators' power must sign each transfer.
Details: [`chain/README.md`](../chain/README.md).

## One specification, four languages

Hashes, Merkle trees, signatures and canonical JSON are defined in [`packages/protocol/SPEC.md`](../packages/protocol/SPEC.md). A Python reference generates test vectors (`packages/protocol/kats`), and
TypeScript, Python and Solidity must reproduce them. The bridge messages in Go have tests of their own against the contracts.
