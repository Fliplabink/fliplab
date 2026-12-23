import type { Hex } from "./api-types.js";
import { encodeAbiParameters, keccak256 } from "viem";
import type { TranscriptEntry, WorkResult } from "./types.js";
import { merkleRoot } from "./merkle.js";
import { canonicalHash, canonicalJson, decimalString } from "./canonical.js";
import { keccak } from "./bytes.js";

const b32 = { type: "bytes32" } as const;
const u256 = { type: "uint256" } as const;
const address = { type: "address" } as const;

/** SPEC section 3. */
export function transcriptLeaf(e: TranscriptEntry): Hex {
  return keccak256(encodeAbiParameters([b32, u256, b32, b32, b32, u256, u256, u256, address, address], [
    e.sessionId, e.turnIndex, e.requestHash, e.responseHash, e.fingerprintHash,
    e.inputTokens, e.outputTokens, e.cumulativeAmount, e.miner, e.agent,
  ]));
}
export const transcriptRoot = (leaves: readonly Hex[]): Hex => merkleRoot(leaves);
export const fingerprintCommitment = (fingerprintHashes: readonly Hex[]): Hex => merkleRoot(fingerprintHashes);
/** Commitment to the first `mid` turns, used while bisecting a dispute. */
export function prefixRoot(leaves: readonly Hex[], mid: number): Hex {
  if (!Number.isInteger(mid) || mid < 0 || mid > leaves.length) throw new Error("Midpoint out of range");
  return merkleRoot(leaves.slice(0, mid));
}
export const FINGERPRINT_CHUNK_BYTES = 258;
export const FINGERPRINT_CHUNK_TOKENS = 32;
export const fingerprintHash = (bytes: Uint8Array): Hex => keccak(bytes);

/** `workId` as both work contracts derive it. */
export function workId(chainId: number | bigint, contract: Hex, agent: Hex, nonce: bigint): Hex {
  return keccak256(encodeAbiParameters([u256, address, address, u256], [BigInt(chainId), contract, agent, nonce]));
}
/** Dispute id slot used in audit verdicts: keccak256(abi.encode("audit", workId, turnIndex)). */
export function auditDisputeId(work: Hex, turnIndex: number): Hex {
  return keccak256(encodeAbiParameters([{ type: "string" }, b32, { type: "uint32" }], ["audit", work, turnIndex]));
}
export function workResultHash(r: WorkResult): Hex {
  return keccak256(encodeAbiParameters([{
    type: "tuple", components: [
      { name: "transcriptRoot", type: "bytes32" }, { name: "fingerprintCommitment", type: "bytes32" },
      { name: "evidenceHash", type: "bytes32" }, { name: "turns", type: "uint32" }, { name: "inputTokens", type: "uint64" },
      { name: "outputTokens", type: "uint64" }, { name: "flopsUsed", type: "uint256" },
    ],
  }], [r]));
}

// --- Section 7 turn objects ---------------------------------------------------------------------------------------
export type TurnMessage = { role: string; content: string };
export type TurnRequest = { messages: TurnMessage[]; model: string; max_tokens: number; seed: number; temperature: string; tools?: string };
export type TurnResponse = { content: string; finish_reason: string; tokens: number[]; tool_calls?: string };
/** Used when a request leaves the field out. Clients in this repo always send explicit values. */
export const TURN_DEFAULTS = { max_tokens: 1024, seed: 0, temperature: "0" } as const;

/** Normal form of a decimal given as number or text: "0.70" -> "0.7", 1 -> "1". */
export function normalDecimal(x: unknown): string {
  if (typeof x === "number") return decimalString(x);
  if (typeof x === "string" && /^-?\d{1,20}(\.\d{1,20})?$/.test(x)) {
    const neg = x.startsWith("-");
    const [i = "0", f = ""] = x.replace("-", "").split(".");
    const int = i.replace(/^0+(?=\d)/, "");
    const frac = f.replace(/0+$/, "");
    const body = frac ? `${int}.${frac}` : int;
    return neg && body !== "0" ? `-${body}` : body;
  }
  throw new Error("Expected a decimal number");
}
const int = (x: unknown, field: string): number => {
  if (typeof x !== "number" || !Number.isSafeInteger(x)) throw new Error(`${field} must be an integer`);
  return x;
};
/**
 * Section 7 only has `role` and a string `content`. A message whose only extra is a null or text-part content is
 * reduced to its text. A message carrying anything else (tool_calls, tool_call_id, name, image parts) keeps all of it:
 * `content` becomes the canonical JSON text of the message without `role`.
 */
export function canonicalMessage(m: unknown): TurnMessage {
  if (!m || typeof m !== "object") throw new Error("Message must be an object");
  const { role, ...rest } = m as Record<string, unknown>;
  if (typeof role !== "string") throw new Error("Message role must be a string");
  const extras = Object.keys(rest).filter((k) => k !== "content" && rest[k] !== undefined && rest[k] !== null);
  const text = flatText(rest.content);
  if (extras.length === 0 && text !== null) return { role, content: text };
  const kept: Record<string, unknown> = {};
  for (const k of extras) kept[k] = rest[k];
  kept.content = text !== null ? text : rest.content;
  return { role, content: canonicalJson(kept) };
}
function flatText(c: unknown): string | null {
  if (c === null || c === undefined) return "";
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string"))
    return c.map((p: { text: string }) => p.text).join("");
  return null;
}
/** Canonical section 7 request from an OpenAI-style chat request (already in wire form, see toWire). */
export function turnRequest(req: Record<string, unknown>): TurnRequest {
  if (!Array.isArray(req.messages)) throw new Error("messages must be an array");
  if (typeof req.model !== "string") throw new Error("model must be a string");
  const tools = Array.isArray(req.tools) && req.tools.length > 0 ? canonicalJson(req.tools) : undefined;
  return {
    messages: req.messages.map(canonicalMessage),
    model: req.model,
    max_tokens: int(req.max_tokens ?? req.max_completion_tokens ?? TURN_DEFAULTS.max_tokens, "max_tokens"),
    seed: int(req.seed ?? TURN_DEFAULTS.seed, "seed"),
    temperature: normalDecimal(req.temperature ?? TURN_DEFAULTS.temperature),
    ...(tools !== undefined ? { tools } : {}),
  };
}
/** Keeps `id`, `type` and `function`, so a streamed call (which also has `index`) hashes like a complete one. */
export function canonicalToolCall(c: unknown): { id: string; type: "function"; function: { name: string; arguments: string } } {
  const o = c as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
  if (typeof o?.id !== "string" || typeof o.function?.name !== "string") throw new Error("Tool call needs an id and a function name");
  const args = o.function.arguments;
  return { id: o.id, type: "function", function: { name: o.function.name, arguments: typeof args === "string" ? args : canonicalJson(args ?? {}) } };
}
/** Canonical section 7 response from an OpenAI-style assistant message. */
export function turnResponse(r: { content: string | null | undefined; finishReason: string; tokens: readonly number[]; toolCalls?: readonly unknown[] | null }): TurnResponse {
  const calls = r.toolCalls && r.toolCalls.length > 0 ? canonicalJson(r.toolCalls.map(canonicalToolCall)) : undefined;
  return { content: r.content ?? "", finish_reason: r.finishReason, tokens: [...r.tokens], ...(calls !== undefined ? { tool_calls: calls } : {}) };
}
export const requestHash = (r: TurnRequest): Hex => canonicalHash(r);
export const responseHash = (r: TurnResponse): Hex => canonicalHash(r);
