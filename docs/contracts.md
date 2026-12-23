# Contracts overview

For developers and operators. Reader-facing version: `apps/web/src/content/docs/contracts.md`. Build, deploy variables, gas and
design notes: [`packages/contracts/README.md`](../packages/contracts/README.md). Hashes and signatures:
[`packages/protocol/SPEC.md`](../packages/protocol/SPEC.md). **No third party has audited these contracts.**

## The token

On mainnet the settlement token is one that already exists: `TOKEN_ADDRESS`, launched through a third-party launchpad. The deploy script
refuses to create one there. It checks code, 18 decimals, symbol, supply and the deny list, and every contract then stores the address
as immutable. `InferenceToken` (fixed supply, minted once) is only for the local chain and the testnet. In
`deployments/<chainId>.json` the key `InferenceToken` holds the settlement token in both cases.

The contracts need `transfer`, `transferFrom` and `approve` to move exact amounts. They do not use permits, burning or minting.

## What each contract does

| Contract | Role | Who may change state, beyond users acting for themselves |
|---|---|---|
| `InferenceGovernor` | Timelock that owns all configurable contracts | Proposer (`GOV_MULTISIG`) schedules, anyone executes after the delay |
| `MinerRegistry` | Miner stakes, endpoints, models, prices | Work contracts lock exposure, `DisputeManager` slashes |
| `VerifierRegistry` | Verifier stakes, signing keys, quorum, fee pool | Governor approves verifiers and names the operator verifier |
| `SessionEscrow` | Fee of one request until it settles or is refunded | Guardian can pause new requests |
| `ComputeChannel` | Deposit for many turns, paid by signed totals | Guardian can pause new channels and top-ups |
| `SpendVault` | Budgets for delegate keys | Owner of each vault only |
| `EarningsVault` | Splits payments and holds the miner's part during the challenge window | `DisputeManager` freezes and refunds |
| `ProofRegistry` | Transcript root, fingerprint commitment and evidence hash per work | Work contracts record, verifiers clear early |
| `EvidenceStore` | Evidence hashes and availability attestations | Verifiers attest |
| `DisputeManager` | Disputes, bisection, verdicts, appeals, slashing | Operator verifier or quorum rules, appeal authority acquits or halts |
| `AuditPool` | Audit fees, dispute bonds for failed audits, lost bonds, sampling seeds | Verifiers commit, anchor and reveal seeds. The governor can move at most half of the balance per call, only to `RewardReserve` |
| `StakingPool` | Staker deposits and their reward share | `RewardReserve` notifies rewards |
| `RewardReserve` | Funded rewards, fixed schedule, daily claim lists | Reward signer posts roots, guardian cancels them |
| `HashlockEscrow` | Hash-locked deals between allowed tokens | Nobody. The token list is fixed at deployment |
| `ComputeUnits` | Prepaid capacity with a miner bond | Miner and holder of each reservation |

## Powers and their limits

| Power | Holder at launch | Delay |
|---|---|---|
| Change parameters inside the limits in the code, approve verifiers, rotate operator verifier, reward signer and guardian, resume paused work | `GOV_MULTISIG` through the timelock | 48 hours |
| Pause new sessions and channels, cancel a reward root in its 2-day window | `GUARDIAN` | none |
| Acquit a miner with a pending fraud verdict. While the operator adjudicates, also send an acquittal back once | `GOV_MULTISIG` as appeal authority | none, within the 48-hour appeal window |
| Halt fraud verdicts | `GOV_MULTISIG` as appeal authority | none. Lifting the halt takes the timelock |
| Move audit money that is not needed to the reward reserve | `GOV_MULTISIG` through the timelock | 48 hours |
| Rule on disputes, report audits, clear payments early | `OPERATOR_VERIFIER`, until three verifiers are active | verdicts wait for the appeal window |
| Post reward roots | `REWARD_SIGNER` | claims open after 2 days |

The appeal authority can never convict. A conviction on appeal takes more than two thirds of the verifiers. A challenger's bounty is at most 10% of the slashed stake and is not paid for operator verdicts.

No role can withdraw user balances. There are no proxies, so a fix means new addresses and a migration by users.

At launch `GOV_MULTISIG` and `GUARDIAN` are the same single-key wallet. What a stolen key could do is described in
[`security-model.md`](security-model.md).

## Parameters

Values: [`packages/config/src/params.ts`](../packages/config/src/params.ts). They are starting settings, not measurements. Six of them are token amounts whose
worth depends on the price: `minMinerStake`, `capacityBondPerGn`, `minVerifierStake`, `challengeBond`, `perVerdictFee` and `dailyRelease0`.
