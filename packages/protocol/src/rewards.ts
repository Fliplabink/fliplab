import type { Hex } from "./api-types.js";
import { encodeAbiParameters, keccak256 } from "viem";
import { merkleProof, merkleRoot } from "./merkle.js";

/** SPEC section 10. */
export function rewardLeaf(epoch: bigint | number, account: Hex, amount: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [BigInt(epoch), account, amount]));
}
export type RewardClaim = { account: Hex; amount: bigint; leaf: Hex; proof: Hex[] };
/** Sorts by account, rejects duplicates, returns the root and one claim per account. */
export function buildRewardTree(epoch: bigint | number, allocations: readonly { account: Hex; amount: bigint }[]): { root: Hex; total: bigint; claims: RewardClaim[] } {
  const sorted = [...allocations].sort((a, b) => (BigInt(a.account) < BigInt(b.account) ? -1 : 1));
  for (let i = 1; i < sorted.length; i++)
    if (BigInt(sorted[i]!.account) === BigInt(sorted[i - 1]!.account)) throw new Error(`Duplicate reward account ${sorted[i]!.account}`);
  const leaves = sorted.map((a) => rewardLeaf(epoch, a.account, a.amount));
  return {
    root: merkleRoot(leaves),
    total: sorted.reduce((s, a) => s + a.amount, 0n),
    claims: sorted.map((a, i) => ({ account: a.account, amount: a.amount, leaf: leaves[i]!, proof: merkleProof(leaves, i) })),
  };
}
