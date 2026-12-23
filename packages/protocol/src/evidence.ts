import type { Hex } from "./api-types.js";
import type { TranscriptEntry, WorkResult } from "./types.js";
import { base64Decode, base64Encode, isAddressHex, isHash, sameHex, sha256Hex } from "./bytes.js";
import { canonicalBytes, canonicalJson } from "./canonical.js";
import { fingerprintCommitment, fingerprintHash, requestHash, responseHash, transcriptLeaf, transcriptRoot, FINGERPRINT_CHUNK_BYTES, type TurnRequest, type TurnResponse } from "./transcript.js";

/** SPEC section 8. */
export const EVIDENCE_VERSION = "infer/evidence/v1";
export type EvidenceTurn = {
  turnIndex: number; request: TurnRequest; response: TurnResponse; promptTokens: number[]; fingerprints: string;
  inputTokens: number; outputTokens: number; cumulativeAmount: string;
};
export type EvidenceBundle = {
  v: typeof EVIDENCE_VERSION; workId: Hex; modelHash: Hex; modelId: string; miner: Hex; agent: Hex; turns: EvidenceTurn[];
};
export type EvidenceTurnInput = Omit<EvidenceTurn, "fingerprints" | "cumulativeAmount"> & { fingerprints: Uint8Array | string; cumulativeAmount: bigint | string };
const MAX_UINT256 = 2n ** 256n - 1n;
const lower = (h: Hex): Hex => h.toLowerCase() as Hex;

export function buildEvidence(b: Omit<EvidenceBundle, "v" | "turns"> & { turns: readonly EvidenceTurnInput[] }): { bundle: EvidenceBundle; bytes: Uint8Array; hash: Hex } {
  const bundle: EvidenceBundle = {
    v: EVIDENCE_VERSION, workId: lower(b.workId), modelHash: lower(b.modelHash), modelId: b.modelId, miner: lower(b.miner), agent: lower(b.agent),
    turns: b.turns.map((t) => ({
      ...t,
      fingerprints: typeof t.fingerprints === "string" ? t.fingerprints : base64Encode(t.fingerprints),
      cumulativeAmount: t.cumulativeAmount.toString(),
    })),
  };
  const bytes = canonicalBytes(bundle);
  parseEvidence(bytes);
  return { bundle, bytes, hash: sha256Hex(bytes) };
}

const fail = (m: string): never => {
  throw new Error(`Invalid evidence: ${m}`);
};
const rec = (x: unknown, what: string): Record<string, unknown> =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : fail(`${what} must be an object`);
const count = (x: unknown, what: string): number => (Number.isSafeInteger(x) && (x as number) >= 0 ? (x as number) : fail(`${what} must be a count`));
const text = (x: unknown, what: string): string => (typeof x === "string" ? x : fail(`${what} must be text`));
const tokenList = (x: unknown, what: string): number[] => (Array.isArray(x) ? x.map((t) => count(t, what)) : fail(`${what} must be a list`));
function onlyKeys(o: Record<string, unknown>, allowed: string[], what: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`unexpected key ${k} in ${what}`);
}

/** Strict parse: the bytes must already be canonical, so two different byte strings never describe the same bundle. */
export function parseEvidence(bytes: Uint8Array): EvidenceBundle {
  let raw: unknown;
  const src = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  try {
    raw = JSON.parse(src);
  } catch {
    fail("not JSON");
  }
  const o = rec(raw, "bundle");
  onlyKeys(o, ["v", "workId", "modelHash", "modelId", "miner", "agent", "turns"], "bundle");
  if (o.v !== EVIDENCE_VERSION) fail("unknown version");
  if (!isHash(o.workId) || !isHash(o.modelHash) || !isAddressHex(o.miner) || !isAddressHex(o.agent)) fail("bad id or address");
  for (const k of ["workId", "modelHash", "miner", "agent"]) if (o[k] !== (o[k] as string).toLowerCase()) fail(`${k} must be lower-case`);
  if (!Array.isArray(o.turns)) fail("turns must be a list");
  const turns = (o.turns as unknown[]).map((x, i): EvidenceTurn => {
    const t = rec(x, `turn ${i}`);
    onlyKeys(t, ["turnIndex", "request", "response", "promptTokens", "fingerprints", "inputTokens", "outputTokens", "cumulativeAmount"], `turn ${i}`);
    if (t.turnIndex !== i) fail(`turn ${i} is out of order`);
    const q = rec(t.request, "request");
    onlyKeys(q, ["messages", "model", "max_tokens", "seed", "temperature", "tools"], "request");
    const messages = Array.isArray(q.messages) ? q.messages : fail("messages must be a list");
    const r = rec(t.response, "response");
    onlyKeys(r, ["content", "finish_reason", "tokens", "tool_calls"], "response");
    const amount = text(t.cumulativeAmount, "cumulativeAmount");
    if (!/^(0|[1-9]\d{0,77})$/.test(amount)) fail("cumulativeAmount must be a decimal string");
    // 78 digits can hold more than a uint256. The leaf could then not be encoded.
    if (BigInt(amount) > MAX_UINT256) fail("cumulativeAmount is out of range");
    return {
      turnIndex: i,
      request: {
        messages: messages.map((m: unknown) => {
          const g = rec(m, "message");
          onlyKeys(g, ["role", "content"], "message");
          return { role: text(g.role, "role"), content: text(g.content, "content") };
        }),
        model: text(q.model, "model"), max_tokens: count(q.max_tokens, "max_tokens"),
        seed: Number.isSafeInteger(q.seed) ? (q.seed as number) : fail("seed must be an integer"),
        temperature: text(q.temperature, "temperature"), ...(q.tools !== undefined ? { tools: text(q.tools, "tools") } : {}),
      },
      response: {
        content: text(r.content, "content"), finish_reason: text(r.finish_reason, "finish_reason"), tokens: tokenList(r.tokens, "tokens"),
        ...(r.tool_calls !== undefined ? { tool_calls: text(r.tool_calls, "tool_calls") } : {}),
      },
      promptTokens: tokenList(t.promptTokens, "promptTokens"),
      fingerprints: text(t.fingerprints, "fingerprints"),
      inputTokens: count(t.inputTokens, "inputTokens"), outputTokens: count(t.outputTokens, "outputTokens"), cumulativeAmount: amount,
    };
  });
  const bundle: EvidenceBundle = { v: EVIDENCE_VERSION, workId: o.workId as Hex, modelHash: o.modelHash as Hex, modelId: text(o.modelId, "modelId"), miner: o.miner as Hex, agent: o.agent as Hex, turns };
  if (canonicalJson(bundle) !== src) fail("bytes are not canonical JSON");
  return bundle;
}

export function evidenceEntries(b: EvidenceBundle): TranscriptEntry[] {
  return b.turns.map((t) => ({
    sessionId: b.workId, turnIndex: BigInt(t.turnIndex), requestHash: requestHash(t.request), responseHash: responseHash(t.response),
    fingerprintHash: fingerprintHash(base64Decode(t.fingerprints)), inputTokens: BigInt(t.inputTokens), outputTokens: BigInt(t.outputTokens),
    cumulativeAmount: BigInt(t.cumulativeAmount), miner: b.miner, agent: b.agent,
  }));
}
export type EvidenceExpectation = Partial<Pick<WorkResult, "transcriptRoot" | "fingerprintCommitment" | "evidenceHash" | "turns" | "inputTokens" | "outputTokens">> & {
  workId?: Hex; modelHash?: Hex; miner?: Hex; agent?: Hex;
};
export type EvidenceReport = {
  ok: boolean; problems: string[]; bundle: EvidenceBundle | null; entries: TranscriptEntry[]; leaves: Hex[];
  transcriptRoot: Hex | null; fingerprintCommitment: Hex | null; evidenceHash: Hex;
};
/** Recomputes everything a bundle claims and compares it with what the chain recorded. It does not re-run the model. */
export function verifyEvidence(bytes: Uint8Array, expected: EvidenceExpectation = {}): EvidenceReport {
  const problems: string[] = [];
  const evidenceHash = sha256Hex(bytes);
  if (expected.evidenceHash && !sameHex(expected.evidenceHash, evidenceHash)) problems.push("Content hash does not match the recorded evidence hash");
  let bundle: EvidenceBundle;
  let entries: TranscriptEntry[];
  let leaves: Hex[], root: Hex, fp: Hex;
  try {
    bundle = parseEvidence(bytes);
    entries = evidenceEntries(bundle);
    leaves = entries.map(transcriptLeaf);
    root = transcriptRoot(leaves);
    fp = fingerprintCommitment(entries.map((e) => e.fingerprintHash));
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
    return { ok: false, problems, bundle: null, entries: [], leaves: [], transcriptRoot: null, fingerprintCommitment: null, evidenceHash };
  }
  const same = (name: string, want: string | undefined, got: string) => {
    if (want !== undefined && !sameHex(want, got)) problems.push(`${name} does not match the record`);
  };
  same("workId", expected.workId, bundle.workId);
  same("modelHash", expected.modelHash, bundle.modelHash);
  same("miner", expected.miner, bundle.miner);
  same("agent", expected.agent, bundle.agent);
  same("Transcript root", expected.transcriptRoot, root);
  same("Fingerprint commitment", expected.fingerprintCommitment, fp);
  if (expected.turns !== undefined && expected.turns !== bundle.turns.length) problems.push("Turn count does not match the record");
  const sum = (k: "inputTokens" | "outputTokens") => entries.reduce((s, e) => s + e[k], 0n);
  if (expected.inputTokens !== undefined && expected.inputTokens !== sum("inputTokens")) problems.push("Input token total does not match the record");
  if (expected.outputTokens !== undefined && expected.outputTokens !== sum("outputTokens")) problems.push("Output token total does not match the record");
  let prev = 0n;
  bundle.turns.forEach((t, i) => {
    if (t.promptTokens.length !== t.inputTokens) problems.push(`Turn ${i}: input token count differs from the prompt tokens`);
    if (t.response.tokens.length !== t.outputTokens) problems.push(`Turn ${i}: output token count differs from the response tokens`);
    const size = base64Decode(t.fingerprints).length;
    if (size % FINGERPRINT_CHUNK_BYTES !== 0 || (t.outputTokens > 0 && size === 0)) problems.push(`Turn ${i}: fingerprint size is wrong`);
    const amount = BigInt(t.cumulativeAmount);
    if (amount < prev) problems.push(`Turn ${i}: cumulative amount decreases`);
    prev = amount;
  });
  return { ok: problems.length === 0, problems, bundle, entries, leaves, transcriptRoot: root, fingerprintCommitment: fp, evidenceHash };
}
