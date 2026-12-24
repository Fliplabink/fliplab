# Contracts

Which contract holds what, who may call it and what the governor can change.

Addresses for this network are on the [contracts page](/contracts).

## Where tokens sit

| Contract | Holds | Leaves to |
|---|---|---|
| `SessionEscrow` | Fees of open sessions | The payment split, or back to the buyer |
| `ComputeChannel` | Channel deposits | The payment split up to the signed total, the rest back to the buyer |
| `EarningsVault` | Miners' shares inside the challenge window | The miner, or the buyer after upheld fraud |
| `SpendVault` | Budgets for delegate keys | Channels and sessions inside the limits, or back to the owner |
| `MinerRegistry` | Miner stakes | The miner after the delay, or slashing |
{{#accounts}}
| `MinerAccounts` | Nothing. Each miner account it makes holds one stake before it is registered, and earnings on their way | The owner's main wallet, or `MinerRegistry` as the stake |
{{/accounts}}
| `VerifierRegistry` | Verifier stakes and the verifier fee pool | Verifiers |
| `StakingPool` | Stakes and staker rewards | Stakers |
| `RewardReserve` | Reward tokens | The schedule only. There is no withdrawal for the owner |
| `AuditPool` | {{pct:split.auditBps}} of payments and slashed stake | Audit fees and dispute bonds. The governor can move a surplus to the reward reserve, never elsewhere |
| `HashlockEscrow` | Both sides of deals | The recipient with the secret, or the sender after the timeout |
| `ComputeUnits` | Prepaid reservations and miner bonds | The miner on delivery. Without one, the price goes back to the holder and the bond to the miner. After proven fraud, both go to the holder |

{{#rh}}
{{ticker}} is an ordinary ERC-20 with a fixed supply. Network costs are paid in ETH.
{{/rh}}
{{#own}}
{{ticker}} is the coin of {{chain}}. The chain also offers it as an ERC-20 at one fixed address, which is the one these contracts accept. A balance there is the coin balance, so nothing has to be wrapped.
{{/own}}

`ProofRegistry`, `EvidenceStore` and `DisputeManager` hold records. `DisputeManager` also holds dispute bonds while a dispute is open.

## What the governor can change

Every parameter has a lower and an upper limit written into its contract. Changes wait {{time:governance.timelockDelay}} in a public timelock. At launch one wallet with a single key proposes them. The same wallet hears appeals and can pause new work or cancel a reward list at once. See the [trust model](/docs/trust).

It cannot create coins, take funds out of escrow, channels, stakes or the reserve, or block refunds and claims. A pause stops new sessions and channels only. Lifting it goes through the timelock.

## How they are built

- Solidity 0.8.26 with OpenZeppelin 5
- No proxies and no upgrades. A new version means new addresses
- Every window uses the block timestamp, never the block number
- Signatures are EIP-712 typed data tied to the chain and to one contract. Contract wallets work through ERC-1271, except as the signer of a channel: that must be a key, so a contract wallet pays through the `SpendVault`

## Tokens in deals

Only tokens on an allowlist can be locked in a deal. Known impostor tokens are refused, and they are listed on the [contracts page](/contracts).

## Audit state

Nobody outside the project has audited these contracts.
