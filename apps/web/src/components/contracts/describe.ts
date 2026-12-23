import type { ContractName } from "@infer/config";
import { isOwnChain } from "@/lib/chain";

/** One line per contract, in the order a session meets them. */
export const contractNotes: [ContractName, string][] = [
  ["InferenceToken", isOwnChain ? "The coin of the network, offered to contracts as an ERC-20. Part of the chain itself." : "The ERC-20. Fixed supply, no mint function, no pause and no blocklist."],
  ["MinerRegistry", "Miner stakes, endpoints, models and prices. Holds the stake that can be taken."],
  ["SessionEscrow", "Holds the fee of a single session until it settles or is refunded."],
  ["ComputeChannel", "Holds a buyer's deposit and pays out against signed states, one per turn."],
  ["SpendVault", "Holds an owner's budget and lets delegate keys spend inside set limits."],
  ["ProofRegistry", "Stores the transcript root, fingerprint commitment and evidence hash of finished work."],
  ["EvidenceStore", "Records which evidence was committed and whether it was found missing. Hashes only."],
  ["EarningsVault", "Splits each payment and holds the miner's part until the challenge window ends."],
  ["VerifierRegistry", "Verifier stakes, signing keys and the fee pool. Checks verdict signatures."],
  ["DisputeManager", "Runs disputes: challenge, answer, narrowing to one turn, verdict, appeal, outcome."],
  ["AuditPool", "Receives the audit part of each payment, pays per audit report, keeps the sampling seeds."],
  ["StakingPool", "Stakes that receive the staker part of reserve releases."],
  ["RewardReserve", "Releases deposited tokens on a fixed schedule and pays epoch claims. Cannot mint."],
  ["HashlockEscrow", "Hash-locked deals between two parties, in allowed tokens."],
  ["ComputeUnits", "Prepaid capacity reservations backed by miner bonds."],
  ["InferenceGovernor", "Timelock in front of every parameter change. It cannot move user balances."],
];
