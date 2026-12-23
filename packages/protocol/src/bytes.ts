import type { Hex } from "./api-types.js";
import { bytesToHex, hexToBytes, keccak256, sha256, stringToBytes } from "viem";

export type HexBytes = Hex;
export const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;
export const ZERO_ADDRESS: Hex = `0x${"0".repeat(40)}`;

export const utf8 = (s: string): Uint8Array => stringToBytes(s);
export const keccak = (data: Uint8Array | Hex): Hex => keccak256(data);
export const sha256Hex = (data: Uint8Array | Hex): Hex => sha256(data);
export const isHash = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
export const isAddressHex = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);
export const sameHex = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Constant-size chunks keep String.fromCharCode away from the argument limit. */
export function base64Encode(data: Uint8Array): string {
  let s = "";
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(s);
}
export function base64Decode(text: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) throw new Error("Invalid base64");
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
export { bytesToHex, hexToBytes };
