import { buildRewardTree } from "@infer/protocol";
import { z } from "zod";

const hex = (n: number) => z.string().regex(new RegExp(`^0x[0-9a-f]{${n}}$`)) as unknown as z.ZodType<`0x${string}`>;
const uint = z.string().regex(/^\d{1,78}$/);
const int = z.number().int().nonnegative();

/** The public file behind RootPosted.uri. Method: docs/rewards-method.md. */
export const epochDocumentSchema = z.object({
  v: z.literal("infer/epoch/v1"),
  chainId: int,
  rewardReserve: hex(40),
  epoch: int, start: int, end: int,
  /** Last confirmed block whose events were counted. */
  asOfBlock: int,
  budget: uint, total: uint, unassigned: uint,
  root: hex(64),
  split: z.object({ miners: int, verifiers: int, agents: int }),
  method: z.object({
    capMultiplier: int,
    /** Payment-weighted median of flops per base unit paid, as a fraction. Null when nothing was eligible. */
    medianRate: z.object({ flops: uint, paid: uint }).nullable(),
    neutralFunders: z.array(hex(40)),
    gasFunderCheck: z.boolean(),
  }),
  allocations: z.array(z.object({
    account: hex(40), amount: uint, roles: z.object({ miner: uint, verifier: uint, agent: uint }),
  })),
  excluded: z.array(z.object({ workId: hex(64), reason: z.string().max(300) })),
});
export type EpochDocument = z.infer<typeof epochDocumentSchema>;

/** Parses a document and recomputes its totals and Merkle root. Throws when anything disagrees. */
export function verifyEpochDocument(raw: unknown, expect: { epoch: number; root: string }): EpochDocument {
  const d = epochDocumentSchema.parse(raw);
  if (d.epoch !== expect.epoch) throw new Error("Document is for another epoch");
  for (const a of d.allocations)
    if (BigInt(a.roles.miner) + BigInt(a.roles.verifier) + BigInt(a.roles.agent) !== BigInt(a.amount)) throw new Error("Role amounts do not add up");
  const tree = buildRewardTree(d.epoch, d.allocations.map((a) => ({ account: a.account, amount: BigInt(a.amount) })));
  if (tree.root.toLowerCase() !== expect.root.toLowerCase() || d.root.toLowerCase() !== expect.root.toLowerCase())
    throw new Error("Allocations do not match the Merkle root");
  if (tree.total !== BigInt(d.total)) throw new Error("Allocations do not match the total");
  return d;
}
