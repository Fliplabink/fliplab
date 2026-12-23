import { canonicalHash, fingerprintCommitment, sessionResultTypedData, workResultToJson, type Hex, type WorkResult } from "@infer/protocol";
import type { InferClient } from "./client.js";
import { InferError, TurnRefusedError } from "./errors.js";
import { postJson, type HttpOptions } from "./http.js";
import { nextAuthNonce, signRequestAuth, type TypedSigner } from "./signer.js";
import { postTurn, resultProblems, turnUrl, verifyTurn, wireChat, type ChatChunk, type ChatRequest, type TurnAnswer, type VerifiedTurn } from "./turns.js";
import type { Json } from "@infer/protocol";

export type SessionFlowOptions = { client: InferClient; signer: TypedSigner; http?: HttpOptions; allowUnverifiedResponse?: boolean };
export type PostedSession = { sessionId: Hex; hash: Hex; wire: { [key: string]: Json } };

/** One paid answer through SessionEscrow: request, wait, run, check, co-sign, confirm. */
export class SessionFlow {
  constructor(private readonly o: SessionFlowOptions) {}

  /** Posts the request on-chain. Only a hash of the messages is public. Keep `wire`: it must be sent unchanged. */
  async post(a: { modelId: string; modelHash: Hex; request: ChatRequest; fee: bigint; flops: bigint; maxLatencyMs: number; acceptDeadline: bigint; miner?: Hex; owner?: Hex }): Promise<PostedSession> {
    const wire = wireChat(a.modelId, a.request);
    const req = {
      modelHash: a.modelHash, maxLatencyMs: a.maxLatencyMs, flops: a.flops, confidential: false, fee: a.fee, acceptDeadline: a.acceptDeadline, requestCommitment: canonicalHash(wire),
      ...(a.miner ? { preferredMiner: a.miner } : {}),
    };
    const s = this.o.client.sessions;
    const tx = a.owner ? await s.requestFromVault(a.owner, req) : await s.request(req);
    return { sessionId: tx.sessionId, hash: tx.hash, wire };
  }
  async waitForAccept(sessionId: Hex, o: { pollMs?: number; signal?: AbortSignal } = {}): Promise<{ miner: Hex }> {
    for (;;) {
      if (o.signal?.aborted) throw new InferError("aborted", "Stopped waiting");
      const s = await this.o.client.sessions.get(sessionId);
      if (s.status === "Accepted") return { miner: s.miner };
      if (s.status !== "Requested") throw new InferError("session_ended", `The session is ${s.status.toLowerCase()}`);
      if (Number(s.request.acceptDeadline) < Date.now() / 1000) throw new InferError("not_accepted", "No miner accepted in time. You can take the fee back now.");
      await new Promise((r) => setTimeout(r, o.pollMs ?? 1000));
    }
  }
  /** Runs the turn, checks it and hands the co-signature to the miner, which submits the result on-chain. */
  async run(p: { sessionId: Hex; wire: { [key: string]: Json }; endpoint?: string }, o: { onChunk?: (c: ChatChunk) => void; signal?: AbortSignal } = {}): Promise<TurnAnswer & { turn: VerifiedTurn; result: WorkResult; txHash: Hex | null; agentSig: Hex }> {
    const { client, signer } = this.o;
    const s = await client.sessions.get(p.sessionId);
    if (s.status !== "Accepted") throw new InferError("wrong_status", `The session is ${s.status.toLowerCase()}, not accepted`);
    const bodyHash = canonicalHash(p.wire);
    if (bodyHash !== s.request.requestCommitment.toLowerCase()) throw new InferError("wrong_request", "These messages are not the ones this session was opened for");
    const endpoint = p.endpoint ?? (await client.contracts.read("MinerRegistry", "endpointOf", [s.miner]));
    const auth = await signRequestAuth(signer, client.contracts.ctx("SpendVault"), { channelId: p.sessionId, bodyHash, nonce: nextAuthNonce() });
    const raw = await postTurn(turnUrl(endpoint, "sessions", p.sessionId, "turns"), { request: p.wire, auth }, { ...this.o.http, ...o });
    const turn = verifyTurn({
      workId: p.sessionId, miner: s.miner, agent: s.request.agent, leaves: [], paidBefore: 0n, price: { fee: s.request.fee },
      ...(this.o.allowUnverifiedResponse ? { allowUnverifiedResponse: true } : {}),
    }, p.wire, raw);
    const result = turn.resultPreview;
    const problems = resultProblems(result, { root: turn.root, fingerprints: fingerprintCommitment([turn.fingerprintHash]), turns: 1, inputTokens: turn.entry.inputTokens, outputTokens: turn.entry.outputTokens });
    if (problems.length > 0) throw new TurnRefusedError(problems);
    const agentSig = await signer.signTypedData(sessionResultTypedData(client.contracts.ctx("SessionEscrow"), p.sessionId, result));
    const reply = await postJson<{ txHash?: Hex } | null>(turnUrl(endpoint, "sessions", p.sessionId, "cosign"), { result: workResultToJson(result), agentSig }, { timeoutMs: 60_000, ...this.o.http });
    return { content: raw.content, toolCalls: raw.toolCalls, finishReason: raw.finishReason, turn, result, txHash: reply?.txHash ?? null, agentSig };
  }
}
