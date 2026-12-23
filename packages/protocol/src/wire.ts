import type { Amount, Hex } from "./api-types.js";
import type { ChannelState, TranscriptEntry, WorkResult } from "./types.js";
import type { TurnRequest, TurnResponse } from "./transcript.js";
import { isAddressHex, isHash } from "./bytes.js";

/** JSON forms used between components (SPEC section 13): amounts are decimal strings, counts are numbers. */
export type ChannelStateJson = { channelId: Hex; nonce: string; cumulativeAmount: Amount; transcriptRoot: Hex; turnCount: number };
export type TranscriptEntryJson = {
  sessionId: Hex; turnIndex: number; requestHash: Hex; responseHash: Hex; fingerprintHash: Hex;
  inputTokens: number; outputTokens: number; cumulativeAmount: Amount; miner: Hex; agent: Hex;
};
export type WorkResultJson = {
  transcriptRoot: Hex; fingerprintCommitment: Hex; evidenceHash: Hex; turns: number;
  inputTokens: number; outputTokens: number; flopsUsed: Amount;
};
export type AuthJson = { nonce: string; expiresAt: number; signature: Hex };
export type SignedStateJson = { state: ChannelStateJson; signature: Hex };
/** The `infer` object a miner returns with every turn. */
export type InferTurnJson = {
  turn: TranscriptEntryJson; fingerprints: string; transcriptRoot: Hex; nextState: ChannelStateJson; resultPreview: WorkResultJson;
  /** Canonical section 7 objects behind requestHash and responseHash. An addition to SPEC section 13. */
  request?: TurnRequest; response?: TurnResponse; ignoredParameters?: string[];
};

const num = (x: bigint | number): number => {
  const n = Number(x);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Count is out of range");
  return n;
};
/** Accepts a decimal string or a safe integer; rejects everything else. */
export function parseUint(x: unknown, field = "value"): bigint {
  if (typeof x === "string" && /^\d{1,78}$/.test(x)) return BigInt(x);
  if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0) return BigInt(x);
  throw new Error(`${field} must be an unsigned integer`);
}
const obj = (x: unknown, what: string): Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`${what} must be an object`);
  return x as Record<string, unknown>;
};
const hash = (x: unknown, field: string): Hex => {
  if (!isHash(x)) throw new Error(`${field} must be a 32-byte hex value`);
  return x;
};
const addr = (x: unknown, field: string): Hex => {
  if (!isAddressHex(x)) throw new Error(`${field} must be an address`);
  return x;
};

export const channelStateToJson = (s: ChannelState): ChannelStateJson => ({
  channelId: s.channelId, nonce: s.nonce.toString(), cumulativeAmount: s.cumulativeAmount.toString(),
  transcriptRoot: s.transcriptRoot, turnCount: s.turnCount,
});
export function channelStateFromJson(x: unknown): ChannelState {
  const o = obj(x, "state");
  return {
    channelId: hash(o.channelId, "channelId"), nonce: parseUint(o.nonce, "nonce"),
    cumulativeAmount: parseUint(o.cumulativeAmount, "cumulativeAmount"),
    transcriptRoot: hash(o.transcriptRoot, "transcriptRoot"), turnCount: num(parseUint(o.turnCount, "turnCount")),
  };
}
export const entryToJson = (e: TranscriptEntry): TranscriptEntryJson => ({
  sessionId: e.sessionId, turnIndex: num(e.turnIndex), requestHash: e.requestHash, responseHash: e.responseHash,
  fingerprintHash: e.fingerprintHash, inputTokens: num(e.inputTokens), outputTokens: num(e.outputTokens),
  cumulativeAmount: e.cumulativeAmount.toString(), miner: e.miner, agent: e.agent,
});
export function entryFromJson(x: unknown): TranscriptEntry {
  const o = obj(x, "turn");
  return {
    sessionId: hash(o.sessionId, "sessionId"), turnIndex: parseUint(o.turnIndex, "turnIndex"),
    requestHash: hash(o.requestHash, "requestHash"), responseHash: hash(o.responseHash, "responseHash"),
    fingerprintHash: hash(o.fingerprintHash, "fingerprintHash"), inputTokens: parseUint(o.inputTokens, "inputTokens"),
    outputTokens: parseUint(o.outputTokens, "outputTokens"), cumulativeAmount: parseUint(o.cumulativeAmount, "cumulativeAmount"),
    miner: addr(o.miner, "miner"), agent: addr(o.agent, "agent"),
  };
}
export const workResultToJson = (r: WorkResult): WorkResultJson => ({
  transcriptRoot: r.transcriptRoot, fingerprintCommitment: r.fingerprintCommitment, evidenceHash: r.evidenceHash,
  turns: r.turns, inputTokens: num(r.inputTokens), outputTokens: num(r.outputTokens), flopsUsed: r.flopsUsed.toString(),
});
export function workResultFromJson(x: unknown): WorkResult {
  const o = obj(x, "result");
  return {
    transcriptRoot: hash(o.transcriptRoot, "transcriptRoot"), fingerprintCommitment: hash(o.fingerprintCommitment, "fingerprintCommitment"),
    evidenceHash: hash(o.evidenceHash, "evidenceHash"), turns: num(parseUint(o.turns, "turns")),
    inputTokens: parseUint(o.inputTokens, "inputTokens"), outputTokens: parseUint(o.outputTokens, "outputTokens"),
    flopsUsed: parseUint(o.flopsUsed, "flopsUsed"),
  };
}
