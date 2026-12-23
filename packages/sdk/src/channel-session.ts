import {
  ZERO_HASH, canonicalHash, channelCloseTypedData, channelStateFromJson, channelStateToJson, channelStateTypedData, fingerprintCommitment, sameHex, turnCost, turnRequest, canonicalBytes, verifyEvidence,
  workResultFromJson, type Eip712Context, type Hex, type SignedStateJson, type WorkResult,
} from "@infer/protocol";
import { EMPTY_RESULT, type InferClient } from "./client.js";
import type { TxResult } from "./contracts.js";
import { InferError, TurnRefusedError } from "./errors.js";
import { fetchEvidence } from "./evidence.js";
import { postJson, type HttpOptions } from "./http.js";
import { nextAuthNonce, signRequestAuth, type TypedSigner } from "./signer.js";
import type { ChannelRecord, ChannelStore } from "./store.js";
import { postTurn, resultProblems, turnUrl, verifyTurn, wireChat, type ChatChunk, type ChatRequest, type TurnAnswer, type VerifiedTurn } from "./turns.js";

export type ChannelSessionOptions = {
  client: InferClient;
  /** Key that is the channel signer: the wallet itself or a SpendVault session key. */
  signer: TypedSigner;
  store: ChannelStore;
  http?: HttpOptions;
  allowUnverifiedResponse?: boolean;
};
export type TurnOutcome = TurnAnswer & { turn: VerifiedTurn; paidTotal: bigint; stateDelivered: boolean };
export type CloseOutcome = { status: "Settled" | "Refunded" | "Closing"; tx: TxResult | null; paid: bigint; result: WorkResult | null; cooperative: boolean; note: string | null; closingUntil: number | null };

/**
 * One payment channel from the buyer's side. Keeps its own transcript, checks each turn and signs only what it has
 * verified. Calls are serialised: a second turn waits for the first.
 */
export class ChannelSession {
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(private record: ChannelRecord, private readonly o: ChannelSessionOptions) {}

  /** Opens a channel on-chain (from the wallet, or from `owner`'s SpendVault balance) and starts its record. */
  static async open(o: ChannelSessionOptions, a: { miner: Hex; modelId: string; deposit: bigint; expiry: bigint; owner?: Hex; endpoint?: string }): Promise<ChannelSession> {
    const miner = await o.client.registry.get(a.miner);
    if (!miner.active) throw new InferError("miner_inactive", "This miner is not active");
    const model = miner.models.find((m) => m.modelId === a.modelId);
    if (!model) throw new InferError("unknown_model", `This miner does not list ${a.modelId}. It lists: ${miner.models.map((m) => m.modelId).join(", ") || "no models"}`);
    const params = { miner: a.miner, modelHash: model.modelHash, deposit: a.deposit, expiry: a.expiry };
    const wallet = o.client.contracts.account().address;
    if (!sameHex(wallet, o.signer.address)) throw new InferError("wrong_signer", "The channel signer must be the key that opens the channel");
    const tx = a.owner && !sameHex(a.owner, wallet) ? await o.client.channels.openFromVault(a.owner, params) : await o.client.channels.open(params);
    const s = new ChannelSession({
      version: 1, chainId: o.client.contracts.chain.id, channelId: tx.channelId, agent: a.owner ?? wallet, signer: o.signer.address, miner: a.miner, modelHash: model.modelHash,
      modelId: a.modelId, endpoint: a.endpoint ?? miner.endpoint, priceInPerM: model.priceInPerM.toString(), priceOutPerM: model.priceOutPerM.toString(), deposit: a.deposit.toString(),
      expiry: Number(a.expiry), viaVault: !!a.owner && !sameHex(a.owner, wallet), leaves: [], fingerprintHashes: [], inputTokens: 0, outputTokens: 0,
      state: { channelId: tx.channelId, nonce: "0", cumulativeAmount: "0", transcriptRoot: ZERO_HASH, turnCount: 0 }, stateSignature: null, authNonce: "0", closed: false,
      openedAt: Math.floor(Date.now() / 1000),
    }, o);
    await s.save();
    return s;
  }
  static async resume(o: ChannelSessionOptions, channelId: Hex): Promise<ChannelSession> {
    const r = await o.store.get(channelId);
    if (!r) throw new InferError("no_record", "There is no local record for this channel");
    if (r.version !== 1) throw new InferError("bad_record", "The channel record has an unknown version");
    if (r.chainId !== o.client.contracts.chain.id) throw new InferError("wrong_chain", `This channel is on chain ${r.chainId}`);
    if (!sameHex(r.signer, o.signer.address)) throw new InferError("wrong_signer", `This channel is signed by ${r.signer}, not by the loaded key`);
    return new ChannelSession(r, o);
  }

  get id(): Hex { return this.record.channelId; }
  get info(): Readonly<ChannelRecord> { return this.record; }
  get deposit(): bigint { return BigInt(this.record.deposit); }
  get spent(): bigint { return BigInt(this.record.state.cumulativeAmount); }
  get available(): bigint { return this.deposit - this.spent; }

  /** Rough upper estimate of a turn's price: about 3 bytes per input token and every allowed output token. */
  estimateCost(request: ChatRequest): bigint {
    const c = turnRequest(wireChat(this.record.modelId, request));
    return turnCost(Math.ceil(canonicalBytes(c).length / 3) + 8 * c.messages.length + 32, c.max_tokens, BigInt(this.record.priceInPerM), BigInt(this.record.priceOutPerM));
  }
  /** Runs one paid turn. Throws TurnRefusedError and signs nothing when the miner's figures are wrong. */
  turn(request: ChatRequest, o: { onChunk?: (c: ChatChunk) => void; signal?: AbortSignal } = {}): Promise<TurnOutcome> {
    return this.serial(async () => {
      const r = this.record;
      if (r.closed) throw new InferError("channel_closed", "This channel is closed");
      if (r.expiry <= Date.now() / 1000) throw new InferError("channel_expired", "This channel has expired");
      const wire = wireChat(r.modelId, request);
      const auth = await this.auth(canonicalHash(wire));
      const signed = this.signedState();
      const raw = await postTurn(turnUrl(r.endpoint, "channels", r.channelId, "turns"), { request: wire, auth, ...(signed ? { state: signed } : {}) }, { ...this.o.http, ...(o.signal ? { signal: o.signal } : {}), ...(o.onChunk ? { onChunk: o.onChunk } : {}) });
      const turn = verifyTurn({
        workId: r.channelId, miner: r.miner, agent: r.agent, leaves: r.leaves, paidBefore: this.spent, deposit: this.deposit, nonce: BigInt(r.state.nonce),
        price: { priceInPerM: BigInt(r.priceInPerM), priceOutPerM: BigInt(r.priceOutPerM) }, ...(this.o.allowUnverifiedResponse ? { allowUnverifiedResponse: true } : {}),
      }, wire, raw);
      const stateSignature = await this.o.signer.signTypedData(channelStateTypedData(this.ctx(), turn.nextState));
      this.record = {
        ...r, authNonce: this.record.authNonce, leaves: [...r.leaves, turn.leaf], fingerprintHashes: [...r.fingerprintHashes, turn.fingerprintHash],
        inputTokens: r.inputTokens + Number(turn.entry.inputTokens), outputTokens: r.outputTokens + Number(turn.entry.outputTokens), state: channelStateToJson(turn.nextState), stateSignature,
      };
      await this.save();
      // The next turn and the close both carry the state again, so a failure here loses nothing.
      const stateDelivered = await this.sendState().then(() => true, () => false);
      return { content: raw.content, toolCalls: raw.toolCalls, finishReason: raw.finishReason, turn, paidTotal: this.spent, stateDelivered };
    });
  }
  /** Sends the latest signed state again. */
  async sendState(): Promise<void> {
    const s = this.signedState();
    if (s) await postJson(turnUrl(this.record.endpoint, "channels", this.id, "state"), s, { timeoutMs: 15_000, ...this.o.http });
  }
  topUp(amount: bigint): Promise<TxResult> {
    return this.serial(async () => {
      const c = this.o.client.channels;
      const tx = this.record.viaVault ? await c.topUpFromVault(this.record.agent, this.id, amount) : await c.topUp(this.id, amount);
      const deposit = this.o.client.contracts.event("ComputeChannel", "ChannelToppedUp", tx.receipt).newDeposit as bigint;
      this.record = { ...this.record, deposit: deposit.toString() };
      await this.save();
      return tx;
    });
  }

  /**
   * Closes together with the miner. Checks the final result (and the evidence file when an evidence URL is set), then gives
   * the miner a moment to submit it. If it does not, submits the same material from here. Either way it settles at once,
   * because both sides signed the same amount. When the miner does not answer or its figures are wrong, starts a close with nothing agreed.
   * After a "Closing" outcome call finishClose() once `closingUntil` has passed.
   */
  close(o: { checkEvidence?: boolean; timeoutMs?: number; minerSubmitMs?: number } = {}): Promise<CloseOutcome> {
    return this.serial(async () => {
      const { channels } = this.o.client;
      const start = await channels.get(this.id);
      if (ended(start)) return this.outcome(null, null, true, null);
      const state = channelStateFromJson(this.record.state);
      const signature = this.record.stateSignature ?? (await this.o.signer.signTypedData(channelStateTypedData(this.ctx(), state)));
      let agreed: { result: WorkResult; minerSig: Hex } | null = null;
      let note: string | null = null;
      try {
        const reply = await postJson<{ result: unknown; minerSig: Hex }>(turnUrl(this.record.endpoint, "channels", this.id, "close"), { state: channelStateToJson(state), signature }, { timeoutMs: o.timeoutMs ?? 60_000, ...this.o.http });
        const result = state.turnCount === 0 ? resultOrEmpty(reply.result) : workResultFromJson(reply.result);
        await this.checkFinal(result, reply.minerSig, o.checkEvidence ?? true);
        agreed = { result, minerSig: reply.minerSig };
      } catch (e) {
        note = e instanceof Error ? e.message : String(e);
      }
      if (agreed) {
        const until = Date.now() + (o.minerSubmitMs ?? 20_000);
        while (Date.now() < until) {
          if (ended(await channels.get(this.id))) return this.outcome(null, agreed.result, true, null);
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, until - Date.now()))));
        }
      }
      const now = await channels.get(this.id);
      if (ended(now)) return this.outcome(null, agreed?.result ?? null, true, note);
      if (now.status === "Closing" && !agreed) return this.outcome(null, null, false, note);
      try {
        const tx = agreed ? await channels.closeCooperative(state, agreed.result, signature, agreed.minerSig) : await channels.closeByAgent(this.id);
        return await this.outcome(tx, agreed?.result ?? null, agreed !== null, note);
      } catch (e) {
        // The miner may have settled between the check and this transaction.
        if (ended(await channels.get(this.id))) return this.outcome(null, agreed?.result ?? null, agreed !== null, note);
        throw e;
      }
    });
  }
  private async outcome(tx: TxResult | null, result: WorkResult | null, cooperative: boolean, note: string | null): Promise<CloseOutcome> {
    const c = await this.o.client.channels.get(this.id);
    if (ended(c)) await this.markClosed();
    return {
      status: c.status as CloseOutcome["status"], tx, paid: ended(c) ? c.cumulativeAmount : this.spent, result, cooperative, note,
      closingUntil: c.status === "Closing" ? Number(c.challengeEndsAt) : null,
    };
  }
  /** Settles a channel whose challenge period is over. The miner is paid the highest signed amount it posted. */
  finishClose(): Promise<TxResult> {
    return this.serial(async () => {
      const tx = await this.o.client.channels.finalize(this.id);
      await this.markClosed();
      return tx;
    });
  }

  private async checkFinal(result: WorkResult, minerSig: Hex, evidence: boolean): Promise<void> {
    const r = this.record;
    const problems = r.leaves.length === 0 ? [] : resultProblems(result, {
      root: r.state.transcriptRoot, fingerprints: fingerprintCommitment(r.fingerprintHashes), turns: r.leaves.length, inputTokens: BigInt(r.inputTokens), outputTokens: BigInt(r.outputTokens),
    });
    if (problems.length > 0) throw new TurnRefusedError(problems);
    const valid = await this.o.client.contracts.public.verifyTypedData({ address: r.miner, signature: minerSig, ...channelCloseTypedData(this.ctx(), r.channelId, BigInt(r.state.nonce), BigInt(r.state.cumulativeAmount), result) } as never);
    if (!valid) throw new InferError("bad_miner_signature", "The miner's close signature is not valid");
    const url = this.o.client.evidenceUrl;
    if (evidence && url && r.leaves.length > 0) {
      const bytes = await fetchEvidence(url, result.evidenceHash, this.o.http);
      const report = verifyEvidence(bytes, { ...result, workId: r.channelId, modelHash: r.modelHash, miner: r.miner, agent: r.agent });
      if (!report.ok) throw new TurnRefusedError(report.problems);
    }
  }
  private ctx(): Eip712Context { return this.o.client.contracts.ctx("ComputeChannel"); }
  private signedState(): SignedStateJson | null {
    return this.record.stateSignature ? { state: this.record.state, signature: this.record.stateSignature } : null;
  }
  private async auth(bodyHash: Hex) {
    const nonce = nextAuthNonce(BigInt(this.record.authNonce));
    this.record = { ...this.record, authNonce: nonce.toString() };
    await this.save();
    return signRequestAuth(this.o.signer, this.o.client.contracts.ctx("SpendVault"), { channelId: this.id, bodyHash, nonce });
  }
  private save(): Promise<void> { return this.o.store.put(this.record); }
  private markClosed(): Promise<void> {
    this.record = { ...this.record, closed: true };
    return this.save();
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
const ended = (c: { status: string }): boolean => c.status === "Settled" || c.status === "Refunded";
/** An unused channel settles nothing, so any well-formed result is fine; a missing one means "all zero". */
const resultOrEmpty = (x: unknown): WorkResult => (x ? workResultFromJson(x) : EMPTY_RESULT);
