# Contracts

Foundry project, Solidity 0.8.26. Every contract is new and **has not been audited**.

```
forge build
forge test                                        # everything except the fork tests
forge test --match-path 'test/invariant/*' -vv    # also prints how often each action ran
RH_RPC_MAINNET=<rpc url> forge test --match-path 'test/fork/*'
slither . --config-file slither.config.json       # triage in SLITHER.md
```

| Folder | Content |
|---|---|
| `src/interfaces` | frozen shared surface |
| `src/base` | one-shot wiring, parameter bounds, pause for new work only, signature checks |
| `script/System.sol` | deploy, wire, hand over; used by the deploy script and by the integration tests |
| `test/core`, `test/ext` | unit tests |
| `test/integration`, `test/invariant` | all real contracts together, with the parameters of `packages/config` |
| `test/regression` | one or more tests per finding of [`docs/security-review.md`](../../docs/security-review.md) |

## Deploying

Build the parameters first: `pnpm --filter @infer/config build` writes `packages/config/params.json`.

```
forge script script/Deploy.s.sol --rpc-url <url> --account <keystore> --sender <address>              # dry run
forge script script/Deploy.s.sol --rpc-url <url> --account <keystore> --sender <address> --broadcast --slow  # writes deployments/<chainId>.unverified.json
forge script script/Verify.s.sol --rpc-url <url>                                                      # sends nothing; writes deployments/<chainId>.json
```

| Variable | Meaning |
|---|---|
| `TOKEN_SYMBOL` | settlement token symbol, always required; must match the token at `TOKEN_ADDRESS` |
| `TOKEN_ADDRESS` | settlement token that already exists. Required on 4663: the token comes from its own launch and this script never creates one there. Checked for code, 18 decimals, symbol, supply and the deny list |
| `TOKEN_NAME` | only when `TOKEN_ADDRESS` is unset (31337, 46630): name of the `InferenceToken` to deploy |
| `GOV_MULTISIG` | proposer of the timelock and first appeal authority; must not be the deployer key |
| `GUARDIAN` | may pause new work and cancel a wrong reward root |
| `OPERATOR_VERIFIER` | adjudicates while fewer than three verifiers are active |
| `REWARD_SIGNER` | posts reward roots |
| `ALLOCATION_RECIPIENTS`, `ALLOCATION_AMOUNTS` | only without `TOKEN_ADDRESS`; comma lists, amounts in base units |
| `RESERVE_FUNDING` | optional; moved into RewardReserve in the same run. The deployer must hold it. Without `TOKEN_ADDRESS`, allocation plus this equals `token.totalSupply` exactly |
| `REWARD_START` | optional unix time; default now |
| `DEAL_TOKENS` | optional comma list of extra tokens for hash-locked deals |
| `CONFIRM_MAINNET` | must be `yes` on chain 4663 |

Only chains 4663, 46630 and 31337 are accepted. On 31337, missing roles and the allocation fall back to the deployer.

**Ownership.** The deployer owns the contracts only while wiring them. The script then nominates the timelock on each one
and calls `InferenceGovernor.acceptOwnershipOf`, which anyone may call because a contract only accepts it after its owner
nominated the timelock. No proposal and no 48-hour wait are needed, and the script fails if any owner is wrong.
If a broadcast stops halfway, continue it with `--resume`; until it finishes, the deployer still owns some contracts.

**Verify.** Forge writes files before the transactions are mined, so what `Deploy.s.sol` writes is only a proposal. `Verify.s.sol`
reads the chain: code, wiring, owners, roles and parameters. Only when all of them match does it write the file that everything else
reads. Run it with the same variables. On 31337 the deploy script writes the final file itself.

## Behaviour worth knowing

- **Appeals.** The timelock delay (48 h) equals the appeal window, so the timelock alone could never act in time.
  `DisputeManager.appealAuthority` (the multisig) can acquit at any time in the window, in both phases, and that is final. While the
  operator adjudicates it can also send an acquittal back for one new ruling. It can never convict. Only more than two thirds
  of the verifiers can turn an acquittal into fraud, and then a new appeal window starts.
- **Halt.** The appeal authority can call `haltVerdicts`. No signed finding is accepted and no fraud verdict is posted or executed
  until the timelock calls `resumeVerdicts`. After that, pending fraud verdicts wait at least one more appeal window.
- **Late answers.** `respond`, `bisect` and `submitResult` count until somebody has recorded the timeout. A fraud verdict that
  rests on silence falls away when the miner answers inside the appeal window.
- **Disputes.** The buyer gets one dispute per work without a bond; active verifiers never post one. An open dispute freezes
  that payment and the miner's stake but does not suspend the miner. Only a pending fraud verdict does. A lost bond goes to the
  audit pool.
- **Who comes first.** One dispute per work is open at a time. The buyer replaces a stranger's dispute, and a failed audit replaces
  any dispute that is not already a signed fraud finding. The replaced challenger gets its bond back unless it had lost.
- **Bisection.** The miner can start it only for `BadTranscript`: otherwise it could force timed moves on a buyer who already
  named the turn. If the challenger stops moving, the quorum rules on the evidence. Midpoint commitments are not checked on-chain; a false one is grounds for a verdict.
- **No verdict.** 14 days after the miner answered, anyone can close the dispute with no fault: bond back, payment released.
- **Refund order.** Buyer first, then the bounty (0 by default), then the audit pool. A second fraud by a miner whose stake is
  already gone refunds only the 85% still held.
- **Reward schedule.** What the schedule releases while the reserve is short is not owed later.
- **Sampling seed.** Only the last 256 block hashes can be read. At about 100 ms per block that is under half a minute after
  the anchor block, so the keeper has to call `anchorEpoch` promptly. A missed anchor is redone and flagged weak.
- **Audit pool.** While no verifier is registered, the network share gathers here too. `releaseSurplus` (timelock) moves at most
  half of the balance per call to `RewardReserve`, and nowhere else.
- **Compute units.** One unit is one hour of the reserved capacity. The holder names a request in `redeem` and posts a session with the
  same commitment. The miner's recorded result of that session proves the delivery, and it is paid once the session can no
  longer be disputed. Proven fraud gives the holder price and bond. With no delivery the holder gets the price back and the
  miner its bond, because the contract cannot see which side failed.

## Gas

Measured by `forge test --match-path 'test/integration/*' --gas-report` (execution only, no transaction base cost or data
fee); median of the calls in that suite.

| Call | Gas |
|---|---|
| `ComputeChannel.openChannel` | 240,632 |
| `ComputeChannel.closeCooperative` (records the proof and settles) | 776,643 |
| `SessionEscrow.submitResult` | 326,586 |
| `SessionEscrow.confirm` | 361,580 |
| `DisputeManager.openDispute` | 372,199 |
