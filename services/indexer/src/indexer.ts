import { isNativeToken, type Deployment } from "@infer/config";
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, notExists, sql } from "drizzle-orm";
import { getAddress, keccak256, toHex, type Address, type Block, type Hex, type Log } from "viem";
import type { ChainClient } from "./chain.js";
import type { Database } from "./db.js";
import { addressBook, decodeLog, seqOf, type AbiMap, type RawEvent } from "./decode.js";
import { errText, silentLogger, type Logger } from "./log.js";
import { applyEvent, PROJECTION_VERSION } from "./project.js";
import * as t from "./schema.js";

export type IndexerOptions = {
  db: Database; client: ChainClient; deployment: Deployment; abis: AbiMap;
  startBlock?: number | undefined; confirmDepth?: number | undefined; maxRange?: number | undefined; log?: Logger;
};
export type TickResult = { head: number; indexed: number; confirmed: number; newEvents: number; reorgTo: number | null };
type BlockRef = { number: number; hash: Hex; timestamp: number };

/** Transfers below one whole token do not count as funding, so dust cannot link two wallets for free. */
const MIN_FUNDING = 10n ** 18n;
type Funder = typeof t.tokenFunders.$inferInsert;

class ChainMoved extends Error {}
const REPLAY_PAGE = 1000;
const INSERT_CHUNK = 500;

async function mapLimit<A, B>(items: readonly A[], limit: number, fn: (a: A) => Promise<B>): Promise<B[]> {
  const out: B[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  }));
  return out;
}

/**
 * Follows the chain head. Raw events are the only input of the projections, and both change in one transaction
 * together with the cursor, so a crash at any point leaves a consistent index.
 *
 * Token transfers are the exception. Anyone can make any number of them, so only the first funder of each account is
 * kept, together with its position on the chain. A reorg removes the rows above the fork and the new blocks fill them in.
 */
export class Indexer {
  readonly #o: Required<Omit<IndexerOptions, "log">> & { log: Logger };
  readonly #book;
  readonly #addresses: Address[];
  readonly #key: string;
  #range: number;
  readonly #token: string;
  readonly #nativeToken: boolean;
  #commits = 0;
  /** Unix ms of the last range that was stored or of the last finished run. */
  progressAt: number | null = null;
  #busy: Promise<TickResult> | null = null;

  constructor(o: IndexerOptions) {
    const startBlock = o.startBlock ?? o.deployment.startBlock;
    this.#o = { ...o, startBlock, confirmDepth: o.confirmDepth ?? 20, maxRange: o.maxRange ?? 5000, log: o.log ?? silentLogger };
    this.#book = addressBook(o.deployment);
    this.#addresses = [...this.#book.keys()].map((a) => getAddress(a));
    this.#key = keccak256(toHex(JSON.stringify([o.deployment.chainId, startBlock, [...this.#book.entries()]])));
    this.#token = o.deployment.contracts.InferenceToken.toLowerCase();
    this.#nativeToken = isNativeToken(this.#token);
    this.#range = this.#o.maxRange;
  }

  /** Creates or validates the cursor. A different deployment restarts from zero; a new reducer version replays. */
  async init(): Promise<void> {
    const { db, startBlock, deployment, log } = this.#o;
    const [s] = await db.select().from(t.syncState);
    if (s && s.deploymentKey === this.#key) {
      if (s.projectionVersion !== PROJECTION_VERSION) await this.rebuild();
      return;
    }
    if (s) log.warn("deployment changed, index restarts from its start block", { startBlock });
    const row = {
      chainId: deployment.chainId, deploymentKey: this.#key, startBlock, indexedBlock: startBlock - 1, indexedAt: 0,
      confirmedBlock: startBlock - 1, confirmedAt: 0, projectionVersion: PROJECTION_VERSION, reorgs: 0,
    };
    await db.transaction(async (tx) => {
      const d = tx as unknown as Database;
      await d.delete(t.events);
      await d.delete(t.blocks);
      for (const table of t.projectionTables) await d.delete(table);
      await d.insert(t.syncState).values({ id: 1, ...row }).onConflictDoUpdate({ target: t.syncState.id, set: row });
    });
  }

  /** Clears every projection and replays the stored raw events. */
  async rebuild(): Promise<void> {
    await this.#o.db.transaction(async (tx) => {
      const d = tx as unknown as Database;
      await this.#lock(d);
      await this.#replay(d);
      await d.update(t.syncState).set({ projectionVersion: PROJECTION_VERSION });
    });
  }

  /** Catches up with the current head. Concurrent callers share one run. */
  tick(): Promise<TickResult> {
    this.#busy ??= this.#tick().finally(() => { this.#busy = null; });
    return this.#busy;
  }

  async run(signal: AbortSignal, intervalMs: number, afterTick?: (r: TickResult) => void): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const r = await this.tick();
        if (r.newEvents || r.reorgTo !== null) this.#o.log.info("indexed", r);
        failures = 0;
        afterTick?.(r);
      } catch (e) {
        failures++;
        this.#o.log.error("tick failed", { error: errText(e), failures });
      }
      const wait = failures ? Math.min(30_000, intervalMs * 2 ** Math.min(failures, 6)) : intervalMs;
      await new Promise<void>((r) => {
        const timer = setTimeout(done, wait);
        function done() { clearTimeout(timer); signal.removeEventListener("abort", done); r(); }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  // --- chain reads ---

  async #block(number: number | "latest"): Promise<BlockRef> {
    const b = (await this.#o.client.getBlock(number === "latest" ? { blockTag: "latest" } : { blockNumber: BigInt(number) })) as Block;
    return { number: Number(b.number), hash: b.hash as Hex, timestamp: Number(b.timestamp) };
  }

  async #fetch(from: number, to: number, tip: BlockRef | null) {
    const { client, abis, log } = this.#o;
    const end = await this.#block(to);
    const logs = (await client.getLogs({ address: this.#addresses, fromBlock: BigInt(from), toBlock: BigInt(to) })) as Log[];
    const isTransfer = (l: Log) => l.address.toLowerCase() === this.#token;
    // Blocks that hold only token transfers are not stored, so a busy token costs no extra block requests.
    const numbers = [...new Set(logs.filter((l) => !isTransfer(l)).map((l) => Number(l.blockNumber)))].filter((n) => n !== to);
    const refs = new Map((await mapLimit(numbers, 8, (n) => this.#block(n))).map((b) => [b.number, b]));
    refs.set(to, end);
    for (const l of logs) {
      const ref = refs.get(Number(l.blockNumber));
      if (l.removed || (ref ? ref.hash !== l.blockHash : !isTransfer(l))) throw new ChainMoved();
    }
    // The range must sit on the block we indexed last, and its end must still be there after the logs were read.
    const [prev, again] = await Promise.all([tip ? this.#block(tip.number) : null, this.#block(to)]);
    if ((tip && prev?.hash !== tip.hash) || again.hash !== end.hash) throw new ChainMoved();
    const events: RawEvent[] = [];
    const funders = new Map<string, Funder>();
    let unknown = 0;
    for (const l of logs) {
      const e = decodeLog(l, this.#book, abis, refs.get(Number(l.blockNumber))?.timestamp ?? 0);
      if (!e) unknown++;
      else if (e.contract !== "InferenceToken") events.push(e);
      else if (e.name === "Transfer" && BigInt(e.args.value as string) >= MIN_FUNDING && e.args.from !== e.args.to) {
        const [account, funder] = [e.args.to as Hex, e.args.from as Hex];
        if (e.seq < (funders.get(account)?.seq ?? Infinity)) funders.set(account, { account, funder, seq: e.seq });
      }
    }
    if (this.#nativeToken) {
      // Sending the chain's own coin leaves no log, so who first paid an account is read from the transactions themselves.
      const all = Array.from({ length: to - from + 1 }, (_, i) => from + i);
      await mapLimit(all, 8, async (n) => {
        const b = (await client.getBlock({ blockNumber: BigInt(n), includeTransactions: true })) as { transactions: { from: Hex; to: Hex | null; value: bigint; transactionIndex: number | null }[] };
        for (const x of b.transactions) {
          if (x.value < MIN_FUNDING || !x.to || x.to === x.from) continue;
          const [account, seq] = [x.to.toLowerCase() as Hex, seqOf(n, Number(x.transactionIndex ?? 0))];
          if (seq < (funders.get(account)?.seq ?? Infinity)) funders.set(account, { account, funder: x.from.toLowerCase() as Hex, seq });
        }
      });
    }
    if (unknown) log.warn("logs without a matching ABI entry were skipped", { from, to, unknown });
    events.sort((a, b) => a.seq - b.seq);
    return { events, funders: [...funders.values()], refs: [...refs.values()] };
  }

  // --- database writes ---

  async #state(db: Database) {
    const [s] = await db.select().from(t.syncState);
    if (!s) throw new Error("Indexer.init() was not called");
    return s;
  }
  async #lock(db: Database) {
    const [s] = await db.select().from(t.syncState).for("update");
    if (!s) throw new Error("Indexer.init() was not called");
    return s;
  }

  async #replay(db: Database) {
    for (const table of t.projectionTables) if (table !== t.tokenFunders) await db.delete(table);
    for (let after = -1; ;) {
      const page = await db.select().from(t.events).where(gt(t.events.seq, after)).orderBy(asc(t.events.seq)).limit(REPLAY_PAGE);
      for (const e of page) await applyEvent(db, e as RawEvent);
      if (page.length < REPLAY_PAGE) return;
      after = page[page.length - 1]!.seq;
    }
  }

  async #commit(from: number, to: number, events: RawEvent[], funders: Funder[], refs: BlockRef[]) {
    await this.#o.db.transaction(async (tx) => {
      const d = tx as unknown as Database;
      const s = await this.#lock(d);
      if (s.indexedBlock !== from - 1 || s.deploymentKey !== this.#key) throw new Error("Another indexer moved the cursor");
      await this.#fillWorkIds(d, events);
      for (let i = 0; i < events.length; i += INSERT_CHUNK) await d.insert(t.events).values(events.slice(i, i + INSERT_CHUNK));
      for (let i = 0; i < refs.length; i += INSERT_CHUNK)
        await d.insert(t.blocks).values(refs.slice(i, i + INSERT_CHUNK))
          .onConflictDoUpdate({ target: t.blocks.number, set: { hash: sql`excluded.hash`, timestamp: sql`excluded.timestamp` } });
      for (let i = 0; i < funders.length; i += INSERT_CHUNK) await d.insert(t.tokenFunders).values(funders.slice(i, i + INSERT_CHUNK)).onConflictDoNothing();
      for (const e of events) await applyEvent(d, e);
      await d.update(t.syncState).set({ indexedBlock: to, indexedAt: refs.find((r) => r.number === to)!.timestamp });
    });
    this.progressAt = Date.now();
  }

  /** Dispute events carry only the dispute id; the work id makes them part of the work's timeline. */
  async #fillWorkIds(db: Database, events: RawEvent[]) {
    const known = new Map<string, Hex>();
    for (const e of events) if (e.disputeId && e.workId) known.set(e.disputeId, e.workId);
    const missing = [...new Set(events.filter((e) => e.disputeId && !e.workId && !known.has(e.disputeId)).map((e) => e.disputeId!))];
    if (missing.length)
      for (const d of await db.select({ id: t.disputes.id, workId: t.disputes.workId }).from(t.disputes).where(inArray(t.disputes.id, missing)))
        known.set(d.id, d.workId);
    for (const e of events) if (e.disputeId && !e.workId) e.workId = known.get(e.disputeId) ?? null;
  }

  async #rollback(fork: number, timestamp: number) {
    await this.#o.db.transaction(async (tx) => {
      const d = tx as unknown as Database;
      const s = await this.#lock(d);
      const removed = await d.delete(t.events).where(gt(t.events.blockNumber, fork)).returning({ seq: t.events.seq });
      await d.delete(t.blocks).where(gt(t.blocks.number, fork));
      await d.delete(t.tokenFunders).where(gte(t.tokenFunders.seq, seqOf(fork + 1, 0)));
      if (removed.length) await this.#replay(d);
      await d.update(t.syncState).set({
        indexedBlock: fork, indexedAt: timestamp, reorgs: s.reorgs + 1,
        ...(s.confirmedBlock > fork ? { confirmedBlock: fork, confirmedAt: timestamp } : {}),
      });
      this.#o.log.warn("reorg", { fork, from: s.indexedBlock, removedEvents: removed.length, belowConfirmed: s.confirmedBlock > fork });
    });
  }

  /** Newest stored block that is still on the chain, or null when none is. */
  async #findFork(head: number): Promise<BlockRef | null> {
    for (let before = head + 1; ;) {
      const page = await this.#o.db.select().from(t.blocks).where(lt(t.blocks.number, before)).orderBy(desc(t.blocks.number)).limit(50);
      if (page.length === 0) return null;
      const matches = async (b: BlockRef) => (await this.#block(b.number)).hash === b.hash;
      if (await matches(page[page.length - 1]!)) {
        let lo = 0;
        let hi = page.length - 1; // page[hi] matches; find the first (newest) match
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (await matches(page[mid]!)) hi = mid;
          else lo = mid + 1;
        }
        return page[lo]!;
      }
      before = page[page.length - 1]!.number;
    }
  }

  async #tick(): Promise<TickResult> {
    const { db, startBlock, confirmDepth, maxRange } = this.#o;
    let newEvents = 0;
    let reorgTo: number | null = null;
    let head = await this.#block("latest");
    let s = await this.#state(db);

    for (let moved = 0; ;) {
      // 1. Is the block we stopped at still part of the chain?
      let tip: BlockRef | null = null;
      if (s.indexedBlock >= startBlock) {
        const [stored] = await db.select().from(t.blocks).where(lte(t.blocks.number, Math.min(head.number, s.indexedBlock)))
          .orderBy(desc(t.blocks.number)).limit(1);
        if (stored && (await this.#block(stored.number)).hash !== stored.hash) {
          const fork = await this.#findFork(stored.number);
          reorgTo = fork?.number ?? startBlock - 1;
          await this.#rollback(reorgTo, fork?.timestamp ?? 0);
          s = await this.#state(db);
          continue;
        }
        // A lagging RPC node looks like a shorter chain. Wait: if it was a real reorg the hashes will differ later.
        if (head.number < s.indexedBlock) break;
        if (stored?.number !== s.indexedBlock) throw new Error("The checkpoint of the last indexed block is missing");
        tip = stored;
      }

      // 2. Next range.
      const from = s.indexedBlock + 1;
      if (from > head.number) break;
      const to = Math.min(head.number, from + this.#range - 1);
      let got;
      try {
        got = await this.#fetch(from, to, tip);
      } catch (e) {
        if (e instanceof ChainMoved) {
          if (++moved > 5) throw new Error("Chain kept changing while it was read");
          head = await this.#block("latest");
          continue;
        }
        if (to === from) throw e;
        this.#range = Math.max(1, Math.floor((to - from + 1) / 2));
        this.#o.log.warn("range too large or RPC error, retrying with a smaller one", { range: this.#range, error: errText(e) });
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      await this.#commit(from, to, got.events, got.funders, got.refs);
      newEvents += got.events.length;
      this.#range = Math.min(maxRange, this.#range * 2);
      s = await this.#state(db);
      if (++this.#commits % 500 === 0) await this.#pruneCheckpoints(s.confirmedBlock);
    }

    // 3. Confirmation line.
    const confirmed = Math.max(startBlock - 1, Math.min(s.indexedBlock, head.number - confirmDepth));
    if (confirmed > s.confirmedBlock) {
      const at = confirmed === s.indexedBlock ? s.indexedAt : confirmed >= 0 ? (await this.#block(confirmed)).timestamp : 0;
      await db.update(t.syncState).set({ confirmedBlock: confirmed, confirmedAt: at }).where(eq(t.syncState.indexedBlock, s.indexedBlock));
    }
    this.progressAt = Date.now();
    return { head: head.number, indexed: s.indexedBlock, confirmed: Math.max(confirmed, s.confirmedBlock), newEvents, reorgTo };
  }

  /** Event blocks stay as checkpoints forever; empty range ends are only needed while they can still be reorganised. */
  async #pruneCheckpoints(confirmed: number) {
    const { db } = this.#o;
    await db.delete(t.blocks).where(and(
      lt(t.blocks.number, confirmed),
      notExists(db.select({ x: sql`1` }).from(t.events).where(eq(t.events.blockNumber, t.blocks.number))),
    ));
  }
}
