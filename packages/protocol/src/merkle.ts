import type { Hex } from "./api-types.js";
import { concatHex, keccak256 } from "viem";
import { ZERO_HASH } from "./bytes.js";

/** Tree leaf node from an already hashed preimage: `leaf = keccak256(x)`, node = `keccak256(leaf)`. */
export const leafNode = (leaf: Hex): Hex => keccak256(leaf);
export function hashPair(a: Hex, b: Hex): Hex {
  const x = a.toLowerCase() as Hex;
  const y = b.toLowerCase() as Hex;
  return keccak256(x < y ? concatHex([x, y]) : concatHex([y, x]));
}
function layers(nodes: readonly Hex[]): Hex[][] {
  const out: Hex[][] = [[...nodes]];
  while (out[out.length - 1]!.length > 1) {
    const cur = out[out.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? hashPair(cur[i]!, cur[i + 1]!) : cur[i]!);
    out.push(next);
  }
  return out;
}
/** Root over `leaves` in index order (SPEC section 2). `leaves` are the single-hashed values. */
export function merkleRoot(leaves: readonly Hex[]): Hex {
  if (leaves.length === 0) return ZERO_HASH;
  const l = layers(leaves.map(leafNode));
  return l[l.length - 1]![0]!;
}
export function merkleProof(leaves: readonly Hex[], index: number): Hex[] {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new Error("Leaf index out of range");
  const proof: Hex[] = [];
  let i = index;
  for (const layer of layers(leaves.map(leafNode)).slice(0, -1)) {
    const sibling = i ^ 1;
    if (sibling < layer.length) proof.push(layer[sibling]!);
    i >>= 1;
  }
  return proof;
}
export function verifyMerkleProof(root: Hex, leaf: Hex, proof: readonly Hex[]): boolean {
  return proof.reduce<Hex>((h, p) => hashPair(h, p), leafNode(leaf)).toLowerCase() === root.toLowerCase();
}
