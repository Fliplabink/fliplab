import { HttpStatusError, InferError, TurnRefusedError, decodeError, type ChannelSession, type ChatChunk, type ChatRequest, type CloseOutcome, type TurnOutcome } from "@infer/sdk";
import type { Hex } from "@infer/protocol";
import { showAmount, type Limits } from "./format.js";

/** The part of ChannelSession the payer uses. */
export type PaidChannel = Pick<ChannelSession, "id" | "deposit" | "spent" | "available" | "info" | "estimateCost" | "turn" | "topUp" | "close">;
export type RunTurn = (request: ChatRequest, o?: { onChunk?: (c: ChatChunk) => void }) => Promise<TurnOutcome>;
export type PayerOptions = {
  limits: Limits;
  open: (deposit: bigint) => Promise<PaidChannel>;
  log: (line: string) => void;
  /** Tokens the model can read and write together. Requests that ask for more output are lowered. */
  contextLength?: number;
  /** Called once a channel holds no more money. */
  onEnded?: (id: Hex) => void;
  /** Unix time by the chain, which decides when a channel has expired. */
  now?: () => number;
  checkEvidence?: boolean;
  minerSubmitMs?: number;
};
type Held = { channel: PaidChannel; outcome: CloseOutcome | null; error: string | null };
export type ChannelSummary = { id: Hex; deposit: bigint; signed: bigint; status: string; paid: bigint; closingUntil: number | null; note: string | null };

const MIN_OUTPUT = 16;
/**
 * Pays for turns within three nested limits. Counts the whole deposit of every channel against the budget until that
 * channel is settled on-chain, because only then is the rest certainly back.
 */
export class Payer {
  private readonly channels: Held[] = [];
  private current: Held | null = null;
  private stopped: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly o: PayerOptions) {}

  /** Tokens deposited or paid so far. Never larger than the budget. */
  get committed(): bigint {
    return this.channels.reduce((s, h) => s + (h.outcome && h.outcome.status !== "Closing" ? h.outcome.paid : h.channel.deposit), 0n);
  }
  get stopReason(): string | null { return this.stopped; }

  /** Turns run one after the other: each one is paid before the next starts. */
  readonly turn: RunTurn = (request, o = {}) =>
    this.serial(async () => {
      if (this.stopped) throw new InferError("stopped", this.stopped);
      for (let attempt = 0; ; attempt++) {
        const held = await this.ready(request);
        try {
          return await held.channel.turn(this.fit(held.channel, request), o);
        } catch (e) {
          if (e instanceof TurnRefusedError) {
            this.stopped = `${e.message}. No more turns are sent to this miner.`;
            throw new InferError("stopped", this.stopped);
          }
          if (attempt > 0 || !(await this.repair(held, e))) throw e;
        }
      }
    });
  /** Opens the first channel now, so that problems show before the agent starts. */
  start(): Promise<void> {
    return this.serial(async () => void (await this.openNew(0n)));
  }
  /** Closes everything that is still open and reports what happened to the money. */
  closeAll(): Promise<ChannelSummary[]> {
    return this.serial(async () => {
      this.stopped ??= "This run has ended";
      for (const h of this.channels) if (!h.outcome) await this.end(h);
      return this.channels.map((h) => ({
        id: h.channel.id, deposit: h.channel.deposit, signed: h.channel.spent, status: h.outcome?.status ?? "Open", paid: h.outcome?.paid ?? h.channel.spent,
        closingUntil: h.outcome?.closingUntil ?? null, note: h.error ?? h.outcome?.note ?? null,
      }));
    });
  }

  /** Handles errors raised before any answer text was sent. Returns true when the turn may be sent once more. */
  private async repair(h: Held, e: unknown): Promise<boolean> {
    if (!(e instanceof HttpStatusError)) return false;
    if (e.status === 402) {
      const need = (e.body as { infer?: { requiredDeposit?: unknown } } | null)?.infer?.requiredDeposit;
      if (typeof need === "string" && /^\d{1,78}$/.test(need)) {
        const missing = BigInt(need) - h.channel.deposit;
        return missing > 0n && this.room(h.channel) >= missing && (await this.grow(h, missing), true);
      }
      // An earlier answer was cut off, so its figures cannot be checked or signed. Leave the channel and start another.
      this.o.log("The miner asks payment for an answer that never fully arrived. Moving to a new channel.");
      await this.end(h);
      return true;
    }
    if (e.code === "channel_closed") {
      await this.end(h);
      return true;
    }
    return false;
  }

  /** The current channel with enough money for the request, or as much as the limits allow. */
  private async ready(request: ChatRequest): Promise<Held> {
    let h = this.current;
    if (h && h.channel.info.expiry <= (this.o.now?.() ?? Date.now() / 1000) + 120) {
      await this.end(h);
      h = null;
    }
    h ??= await this.openNew(0n);
    const wanted = this.price(h.channel, request, this.outputLimit(request));
    if (h.channel.available >= wanted) return h;
    const least = this.price(h.channel, request, MIN_OUTPUT);
    const reachable = h.channel.available + this.room(h.channel);
    if (reachable < wanted && h.channel.deposit >= this.o.limits.maxChannel && h.channel.spent > 0n) {
      // The channel is full. Settling it frees its unused part for a new one.
      const free = this.o.limits.budget - this.committed + h.channel.available;
      const next = free < this.o.limits.maxChannel ? free : this.o.limits.maxChannel;
      if (next > reachable && next >= least) {
        this.o.log("This channel reached --max-channel. Closing it and opening a new one.");
        await this.end(h);
        return this.openNew(wanted);
      }
    }
    if (reachable < least) throw new InferError("budget_reached", `The budget of ${showAmount(this.o.limits.budget)} tokens does not cover this request. ${showAmount(this.committed)} are in use. Start again with a larger --budget, --max-channel or both`);
    const missing = wanted - h.channel.available;
    const room = this.room(h.channel);
    if (room > 0n) await this.grow(h, missing < room ? missing : room);
    return h;
  }
  private async openNew(need: bigint): Promise<Held> {
    const { topUp, maxChannel, budget } = this.o.limits;
    const free = budget - this.committed;
    const deposit = [steps(need > topUp ? need : topUp, topUp), maxChannel, free].reduce((a, b) => (a < b ? a : b));
    if (deposit <= 0n) throw new InferError("budget_reached", `The budget of ${showAmount(budget)} tokens is used up`);
    const channel = await this.o.open(deposit);
    this.current = { channel, outcome: null, error: null };
    this.channels.push(this.current);
    this.o.log(`Opened channel ${channel.id} with ${showAmount(deposit)} tokens`);
    return this.current;
  }
  private room(c: PaidChannel): bigint {
    const a = this.o.limits.maxChannel - c.deposit, b = this.o.limits.budget - this.committed;
    const r = a < b ? a : b;
    return r > 0n ? r : 0n;
  }
  /** One transaction of as many --top-up steps as needed. */
  private async grow(h: Held, missing: bigint): Promise<void> {
    const room = this.room(h.channel);
    const step = steps(missing, this.o.limits.topUp);
    const amount = step < room ? step : room;
    if (amount <= 0n) return;
    await h.channel.topUp(amount);
    this.o.log(`Added ${showAmount(amount)} tokens to the channel. ${showAmount(this.o.limits.budget - this.committed)} of the budget are left`);
  }
  private async end(h: Held): Promise<void> {
    if (this.current === h) this.current = null;
    try {
      h.outcome = await h.channel.close({ checkEvidence: this.o.checkEvidence ?? true, ...(this.o.minerSubmitMs === undefined ? {} : { minerSubmitMs: this.o.minerSubmitMs }) });
      if (h.outcome.status !== "Closing") this.o.onEnded?.(h.channel.id);
    } catch (e) {
      h.error = decodeError(e).message;
      this.o.log(`Could not close channel ${h.channel.id}: ${h.error}`);
    }
  }

  private price(c: PaidChannel, r: ChatRequest, maxTokens: number): bigint {
    return c.estimateCost({ ...r, max_tokens: maxTokens });
  }
  private outputLimit(r: ChatRequest): number {
    const asked = r.max_tokens ?? 1024;
    const ctx = this.o.contextLength ?? 0;
    if (ctx <= 0) return asked;
    const input = Math.ceil(new TextEncoder().encode(JSON.stringify([r.messages, r.tools ?? []])).length / 4);
    return Math.min(asked, Math.max(MIN_OUTPUT, ctx - input - 1));
  }
  /** Lowers max_tokens until the worst case fits what the channel still holds. */
  private fit(c: PaidChannel, r: ChatRequest): ChatRequest {
    let max = this.outputLimit(r);
    if (this.price(c, r, max) > c.available) {
      let low = 1, high = max;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (this.price(c, r, mid) <= c.available) low = mid;
        else high = mid - 1;
      }
      max = low;
    }
    return { ...r, max_tokens: max };
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
const steps = (need: bigint, step: bigint): bigint => ((need + step - 1n) / step) * step;
