import type { Address } from "viem";

export const contractNames = [
  "InferenceToken", "InferenceGovernor", "MinerRegistry", "VerifierRegistry", "ProofRegistry", "EvidenceStore",
  "EarningsVault", "AuditPool", "StakingPool", "RewardReserve", "SessionEscrow", "ComputeChannel", "SpendVault",
  "DisputeManager", "HashlockEscrow", "ComputeUnits",
] as const;
export type ContractName = (typeof contractNames)[number];
/** Shape of deployments/<chainId>.json, written by packages/contracts/script/Deploy.s.sol. */
export type Deployment = {
  chainId: number;
  startBlock: number;
  deployedAt: number;
  /** `MinerAccounts` makes the accounts that hold a miner's stake for its owner. Older deployments have none. */
  contracts: Record<ContractName, Address> & { MinerAccounts?: Address };
  /** Extra ERC-20s allowed in hash-locked deals on this chain. */
  dealTokens: { address: Address; symbol: string; decimals: number }[];
  /** Amounts in base units that were set for this deployment and differ from params.ts, for example "miner.minMinerStake". */
  sized?: Record<string, string>;
  /** On our own chain: the two ends of the bridge, and the token on the other chain. */
  bridge?: { chainId: number; token: Address; vault: Address; gate: Address };
};
export function parseDeployment(raw: unknown): Deployment {
  const d = (typeof raw === "string" ? JSON.parse(raw) : raw) as Deployment;
  if (!d || typeof d.chainId !== "number" || !d.contracts) throw new Error("Invalid deployment file");
  for (const n of contractNames)
    if (!/^0x[0-9a-fA-F]{40}$/.test(d.contracts[n] ?? "")) throw new Error(`Deployment is missing ${n}`);
  return d;
}
