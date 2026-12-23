# @infer/sdk

TypeScript client (viem). Browser-safe; `@infer/sdk/node` adds a file store.

- `InferClient` groups on-chain actions: `registry`, `verifiers`, `sessions`, `channels`, `proofs`, `earnings`, `disputes`,
  `staking`, `rewards`, `spendVault`, `hashlock`, `units`. Every write is simulated first and returns `{hash, receipt}`.
- `ChannelSession` runs paid turns. It recomputes hashes, leaf, root, cost and the next state, and signs only when they match.
  `SessionFlow` does the same for one flat-fee answer.
- `decodeError(e)` turns contract, wallet and network errors into one sentence.

Limits: the SDK checks bookkeeping, not the model. Whether the named model produced the answer is spot-checked by audits.

`pnpm --filter @infer/sdk test` starts a private anvil, deploys the real contracts and runs against them.
