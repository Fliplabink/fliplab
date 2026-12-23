# Slither triage

`slither . --config-file slither.config.json` over `src/` (slither from the Python tool environment, solc 0.8.26).
Result: **0 High, 28 Medium**. Low, informational and optimisation findings are switched off in the config and were not
triaged. Every Medium was read; none needs a code change.

| Detector | Where | Why it stays |
|---|---|---|
| reentrancy-no-eth | `RewardReserve.setDailyRelease0` | `nonReentrant`, owner only. It releases at the old rate first, on purpose; the calls go to the settlement token and the wired staking pool. |
| reentrancy-no-eth (5) | `DisputeManager`: `openDispute`, `reportAudit`, `respond`, `resolveTimeout`, `_displace` | Every public function that changes a dispute is `nonReentrant`. Before the last write they call only wired contracts of this system and the settlement token, whose code is fixed at deployment. `_displace` closes the old dispute completely before a new one is opened. |
| incorrect-equality (8) | `MinerRegistry.servesModel`, `SpendVault._spentToday`, `AuditPool.payVerdictFee`, `AuditPool.anchorEpoch`, `AuditPool._blockHash`, `DisputeManager._afterHalt`, `RewardReserve._release` (2) | Comparisons with an enum, a day number, a missing hash, a time that was never set, a return data length, or an early return on zero. No outcome depends on hitting an exact balance. |
| uninitialized-local (2) | `SessionEscrow.timeout` (`minerFault`), `DisputeManager._executeFraud` (`bounty`) | Zero is the intended starting value. |
| unused-return (12) | `ECDSA.tryRecover` third value, `slashLiveness`, tuple getters, `checkQuorum` signers | Only the needed part of a tuple is read. The error value of `tryRecover` is always checked. |
