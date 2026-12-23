import {
  FINGERPRINT_CHUNK_BYTES, FINGERPRINT_CHUNK_TOKENS, base64Decode, canonicalBytes, channelStateFromJson, entryFromJson, fingerprintHash, isHash, maxInputTokens, requestHash, responseHash, sameHex, toWire,
  transcriptLeaf, transcriptRoot, turnRequest, turnResponse, workResultFromJson, TURN_DEFAULTS, turnCost, type ChannelState, type Hex, type InferTurnJson, type Json, type TranscriptEntry,
  type WorkResult,
} from "@infer/protocol";
import { InferError, TurnRefusedError } from "./errors.js";
import { joinUrl, readSse, request, type HttpOptions } from "./http.js";

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ChatMessage = { role: string; content?: unknown; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };
/** OpenAI chat request. `model`, `max_tokens`, `seed` and `temperature` are filled in when missing. */
export type ChatRequest = { messages: ChatMessage[]; max_tokens?: number; temperature?: number | string; seed?: number; tools?: unknown[]; stream?: boolean; [key: string]: unknown };
export type ChatChunk = {
  id?: string; choices: { index: number; delta: { role?: string; content?: string | null; tool_calls?: { index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
};
export type TurnAnswer = { content: string; toolCalls: ToolCall[]; finishReason: string };
export type RawTurn = TurnAnswer & { infer: InferTurnJson };
export type SessionPrices = { priceInPerM: bigint; priceOutPerM: bigint };

/** Fills defaults and returns the exact object that is signed, sent and hashed. */
export function wireChat(model: string, r: ChatRequest): { [key: string]: Json } {
  return toWire({
    ...r, model, max_tokens: r.max_tokens ?? TURN_DEFAULTS.max_tokens, seed: r.seed ?? TURN_DEFAULTS.seed, temperature: r.temperature ?? TURN_DEFAULTS.temperature, stream: r.stream ?? false,
  }) as { [key: string]: Json };
}

type Completion = { choices: { message: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason: string }[]; infer: InferTurnJson };
/** Posts one paid turn and collects the answer. `onChunk` receives OpenAI chunks as they arrive when streaming. */
export async function postTurn(url: string, body: { request: { [key: string]: Json }; auth: unknown; state?: unknown }, o: HttpOptions & { onChunk?: (c: ChatChunk) => void } = {}): Promise<RawTurn> {
  const res = await request(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }, { timeoutMs: 600_000, ...o });
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const c = (await res.json()) as Completion;
    const choice = c.choices?.[0];
    if (!choice || !c.infer) throw new InferError("bad_response", "The miner's answer has no result data");
    return { content: choice.message.content ?? "", toolCalls: choice.message.tool_calls ?? [], finishReason: choice.finish_reason, infer: c.infer };
  }
  if (!res.body) throw new InferError("bad_response", "The miner sent an empty stream");
  let content = "";
  let finishReason = "";
  let infer: InferTurnJson | null = null;
  const calls: ToolCall[] = [];
  for await (const e of readSse(res.body)) {
    if (e.data === "[DONE]") break;
    let data: unknown;
    try {
      data = JSON.parse(e.data);
    } catch {
      throw new InferError("bad_response", "The miner sent a broken stream");
    }
    if (e.event === "infer") {
      infer = data as InferTurnJson;
      continue;
    }
    const failure = (data as { error?: { code?: string; message?: string } }).error;
    if (e.event === "error" || failure) throw new InferError(failure?.code ?? "stream_error", failure?.message ?? "The miner stopped the stream");
    const chunk = data as ChatChunk;
    const choice = chunk.choices?.[0];
    if (choice) {
      content += choice.delta?.content ?? "";
      for (const t of choice.delta?.tool_calls ?? []) {
        const c = (calls[t.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (t.id) c.id = t.id;
        if (t.function?.name) c.function.name += t.function.name;
        c.function.arguments += t.function?.arguments ?? "";
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    o.onChunk?.(chunk);
  }
  if (!infer) throw new InferError("stream_cut", "The stream ended before the miner sent the result data. Nothing was signed for this turn.");
  return { content, toolCalls: calls.filter(Boolean), finishReason, infer };
}
export const turnUrl = (endpoint: string, kind: "channels" | "sessions", id: Hex, action: string): string => joinUrl(endpoint, `/${kind}/${id}/${action}`);

export type TurnContext = {
  workId: Hex; miner: Hex; agent: Hex; leaves: readonly Hex[];
  /** Amount owed before this turn. */
  paidBefore: bigint;
  /** Per-token prices for channels, a flat fee for sessions. */
  price: SessionPrices | { fee: bigint };
  /** Deposit of the channel; signed amounts may never pass it. */
  deposit?: bigint;
  /** Nonce of the last signed state (channels only). */
  nonce?: bigint;
  /** Accept an answer without output token ids. Its response hash can then only be checked later, from the evidence. */
  allowUnverifiedResponse?: boolean;
};
export type VerifiedTurn = {
  entry: TranscriptEntry; leaf: Hex; root: Hex; fingerprintHash: Hex; nextState: ChannelState; resultPreview: WorkResult; cost: bigint;
  /** False when the miner sent no token ids and the caller allowed that. */
  responseChecked: boolean;
};

/**
 * Recomputes everything a buyer can check without the model: request and response hashes from local bytes, the
 * fingerprint hash and size, the token counts against hard limits, the cost against the price list, the leaf, the root
 * and the next state. Throws TurnRefusedError when anything is off, so the caller never signs it.
 */
export function verifyTurn(ctx: TurnContext, wire: { [key: string]: Json }, raw: RawTurn): VerifiedTurn {
  const bad: string[] = [];
  let entry: TranscriptEntry;
  let nextState: ChannelState;
  let preview: WorkResult;
  let fp: Uint8Array;
  try {
    entry = entryFromJson(raw.infer.turn);
    nextState = channelStateFromJson(raw.infer.nextState);
    preview = workResultFromJson(raw.infer.resultPreview);
    fp = base64Decode(raw.infer.fingerprints);
    if (!isHash(raw.infer.transcriptRoot)) throw new Error("transcriptRoot is missing");
  } catch (e) {
    throw new TurnRefusedError([`the result data is malformed (${e instanceof Error ? e.message : String(e)})`]);
  }
  const check = (ok: boolean, message: string) => void (ok || bad.push(message));
  const canonical = turnRequest(wire);
  check(sameHex(entry.sessionId, ctx.workId), "the turn belongs to a different channel or session");
  check(entry.turnIndex === BigInt(ctx.leaves.length), "the turn number is wrong");
  check(sameHex(entry.miner, ctx.miner) && sameHex(entry.agent, ctx.agent), "the miner or buyer address is wrong");
  check(sameHex(entry.requestHash, requestHash(canonical)), "the recorded request differs from what was sent");

  const tokens: unknown = raw.infer.response?.tokens;
  let responseChecked = false;
  if (Array.isArray(tokens) && tokens.every((t: unknown): t is number => Number.isSafeInteger(t) && (t as number) >= 0)) {
    check(BigInt(tokens.length) === entry.outputTokens, "the output token count differs from the tokens sent");
    let local: Hex | null = null;
    try {
      local = responseHash(turnResponse({ content: raw.content, finishReason: raw.finishReason, tokens, toolCalls: raw.toolCalls }));
    } catch {
      local = null;
    }
    check(local !== null && sameHex(entry.responseHash, local), "the recorded answer differs from what was received");
    responseChecked = true;
  } else check(ctx.allowUnverifiedResponse === true, "the miner did not send the output token ids, so the answer cannot be checked");

  check(sameHex(entry.fingerprintHash, fingerprintHash(fp)), "the fingerprint hash is wrong");
  const chunks = Math.ceil(Number(entry.outputTokens) / FINGERPRINT_CHUNK_TOKENS);
  check(fp.length === chunks * FINGERPRINT_CHUNK_BYTES, "the fingerprints do not cover every output token");
  check(entry.outputTokens <= BigInt(canonical.max_tokens), "more output tokens were counted than requested");
  check(entry.inputTokens <= BigInt(maxInputTokens(canonicalBytes(canonical).length, canonical.messages.length)), "the input token count is not possible for this request");

  let cost: bigint;
  if ("fee" in ctx.price) {
    cost = ctx.price.fee - ctx.paidBefore;
    check(entry.cumulativeAmount === ctx.price.fee, "the amount differs from the agreed fee");
  } else {
    const listed = turnCost(entry.inputTokens, entry.outputTokens, ctx.price.priceInPerM, ctx.price.priceOutPerM);
    cost = entry.cumulativeAmount - ctx.paidBefore;
    check(cost >= 0n, "the total amount went down");
    check(cost <= listed, `the charge (${cost}) is higher than the listed price (${listed})`);
  }
  const leaf = transcriptLeaf(entry);
  const root = transcriptRoot([...ctx.leaves, leaf]);
  check(sameHex(raw.infer.transcriptRoot, root), "the transcript root is wrong");
  if (ctx.nonce !== undefined) {
    check(sameHex(nextState.channelId, ctx.workId), "the next state is for a different channel");
    check(nextState.nonce === ctx.nonce + 1n, "the next state has the wrong nonce");
    check(nextState.cumulativeAmount === entry.cumulativeAmount, "the next state asks for a different amount");
    check(sameHex(nextState.transcriptRoot, root), "the next state has the wrong transcript root");
    check(nextState.turnCount === ctx.leaves.length + 1, "the next state has the wrong number of turns");
    if (ctx.deposit !== undefined) check(nextState.cumulativeAmount <= ctx.deposit, "the amount is larger than the deposit");
  }
  if (bad.length > 0) throw new TurnRefusedError(bad);
  return { entry, leaf, root, fingerprintHash: entry.fingerprintHash, nextState, resultPreview: preview, cost, responseChecked };
}
/** Compares a final result with locally kept totals. Used before co-signing or closing. */
export function resultProblems(r: WorkResult, want: { root: Hex; fingerprints: Hex; turns: number; inputTokens: bigint; outputTokens: bigint }): string[] {
  const bad: string[] = [];
  if (!sameHex(r.transcriptRoot, want.root)) bad.push("the final transcript root is wrong");
  if (!sameHex(r.fingerprintCommitment, want.fingerprints)) bad.push("the final fingerprint commitment is wrong");
  if (r.turns !== want.turns) bad.push("the final number of turns is wrong");
  if (r.inputTokens !== want.inputTokens || r.outputTokens !== want.outputTokens) bad.push("the final token totals are wrong");
  if (want.turns > 0 && /^0x0{64}$/.test(r.evidenceHash)) bad.push("the evidence hash is missing");
  return bad;
}
