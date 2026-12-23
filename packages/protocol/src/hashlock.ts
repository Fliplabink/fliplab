import type { Hex } from "./api-types.js";
import { hexToBytes, sha256 } from "viem";
import { isHash, sameHex } from "./bytes.js";
export function hashlockOf(preimage: Hex): Hex {
  if (!isHash(preimage)) throw new Error("Preimage must be 32 bytes");
  return sha256(hexToBytes(preimage));
}
export const verifyPreimage = (hashlock: Hex, preimage: Hex): boolean => sameHex(hashlockOf(preimage), hashlock);
