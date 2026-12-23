import { mainnetIds, type Deployment } from "@infer/config";
import { contractAbis, errText, readMany, schema as t, storeEpochDocument, type ChainClient, type Database, type EpochDocument, type Logger } from "@infer/indexer";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import type { Account, Hex } from "viem";
import { computeEpoch, finalAt, funderToReview, type EpochInput } from "./epoch.js";
import { EPOCH_LENGTH, epochWindow, loadEpochInput, toDocument } from "./epoch-input.js";
import type { Executor } from "./executor.js";

/** Older finished epochs without a root are left alone. */
const LOOKBACK = 14;
export type EpochOptions = {
  db: Database; client: ChainClient; deployment: Deployment; executor: Executor; log: Logger; keeper: Account;
  rewardSigner: Account | null; publicUrl: string | undefined; neutralFunders: readonly Hex[]; releaseWhenEmpty?: boolean; explorerApi: string | undefined;
};

/** Releases what the schedule made due once per epoch, then prepares and, with the signer key, posts epoch roots. */
export class EpochRunner {
  #releasedInEpoch: number | null = null;
  /** First funder that excluded a large part of the last prepared epoch. */
  #candidate: Hex | null = null;
  constructor(private readonly o: EpochOptions) {}

  /**
   * On mainnet buyers and miners get their first tokens from the same launchpad and pool. Without those on the neutral
   * list nearly everyone looks commonly controlled, so no epoch is prepared until the list is set.
   */
  get missingNeutralFunders(): boolean {
    return mainnetIds.includes(this.o.deployment.chainId) && !this.o.neutralFunders.length;
  }
  get alerts(): string[] {
    return [...(this.missingNeutralFunders ? ["neutral_funders_missing"] : []), ...(this.#candidate ? [`neutral_funder_candidate:${this.#candidate}`] : [])];
  }

  #reserve(functionName: string, ...args: unknown[]) {
    return { address: this.o.deployment.contracts.RewardReserve, abi: contractAbis.RewardReserve, functionName, args };
  }

  async run(): Promise<void> {
    const { db, client, executor, keeper, log } = this.o;
    const [startTimeRaw, currentRaw] = (await readMany(client, [this.#reserve("startTime"), this.#reserve("currentEpoch")])) as [bigint, bigint];
    const startTime = Number(startTimeRaw);
    const current = Number(currentRaw);

    // By default also with an empty reserve: the schedule then drops what it could not pay instead of saving it up.
    if (this.#releasedInEpoch === null) {
      const [last] = await db.select({ at: t.releases.at }).from(t.releases).orderBy(desc(t.releases.seq)).limit(1);
      this.#releasedInEpoch = last ? Math.floor((last.at - startTime) / EPOCH_LENGTH) : -1;
    }
    if (current > this.#releasedInEpoch && (this.o.releaseWhenEmpty !== false || ((await client.readContract(this.#reserve("reserveBalance"))) as bigint) > 0n)) {
      const r = await executor.execute({ key: `RewardReserve.release:${current}`, contract: "RewardReserve", functionName: "release", args: [] }, keeper);
      if (r === "sent") this.#releasedInEpoch = current;
      else if (r !== "skipped") log.warn("release did not go through", { epoch: current, outcome: r });
    }

    if (this.missingNeutralFunders) {
      log.error("no epoch is prepared: NEUTRAL_FUNDERS is empty, set it to the addresses that sell or hand out the token");
      return;
    }
    const [s] = await db.select().from(t.syncState);
    if (!s) return;
    const from = Math.max(0, current - LOOKBACK);
    const posted = new Map((await db.select().from(t.epochs).where(and(gte(t.epochs.epoch, from), lt(t.epochs.epoch, current)))).map((e) => [e.epoch, e]));
    let budget = (await client.readContract(this.#reserve("epochBudget"))) as bigint;

    const pending: Omit<EpochInput, "budget">[] = [];
    for (let epoch = from; epoch < current; epoch++) {
      const root = posted.get(epoch);
      if (root && !root.cancelled) continue;
      // Every event of the epoch must be beyond the reorg depth before it is counted.
      if (s.confirmedAt < epochWindow(epoch, startTime).end) break;
      const input = await loadEpochInput(db, epoch, { deployment: this.o.deployment, startTime, neutralFunders: this.o.neutralFunders, explorerApi: this.o.explorerApi, log });
      const due = input.works.some((w) => { const at = finalAt(w); return at !== null && at >= input.start && at < input.end; });
      if (due || input.verifiers.length) pending.push(input);
    }

    for (const [i, input] of pending.entries()) {
      try {
        const cancelledRoot = posted.get(input.epoch)?.root;
        let doc = await this.#draft(input.epoch, cancelledRoot);
        if (!doc || BigInt(doc.total) > budget) {
          // After an outage several epochs share what was released meanwhile, instead of the first one taking it all.
          const full: EpochInput = { ...input, budget: budget / BigInt(pending.length - i) };
          const result = computeEpoch(full);
          this.#candidate = funderToReview(full, result);
          if (this.#candidate) log.warn("one first token funder excludes much of this epoch; add it to NEUTRAL_FUNDERS if it is a pool, a launchpad or an exchange", { epoch: input.epoch, funder: this.#candidate });
          if (result.total === 0n) continue;
          doc = toDocument(full, result, { chainId: this.o.deployment.chainId, rewardReserve: this.o.deployment.contracts.RewardReserve, asOfBlock: s.confirmedBlock });
          if (doc.root === cancelledRoot) {
            log.error("epoch root was cancelled and the same root came out again; an operator has to look at it", { epoch: input.epoch });
            continue;
          }
          await storeEpochDocument(db, doc);
          log.info("epoch root prepared", { epoch: doc.epoch, root: doc.root, total: doc.total, excluded: doc.excluded.length });
        }
        budget -= BigInt(doc.total);
        if (this.o.rewardSigner)
          await executor.execute({
            key: `RewardReserve.postRoot:${doc.epoch}:${doc.root}`, contract: "RewardReserve", functionName: "postRoot",
            args: [BigInt(doc.epoch), doc.root, BigInt(doc.total), `${this.o.publicUrl!.replace(/\/+$/, "")}/epochs/${doc.epoch}`],
          }, this.o.rewardSigner);
      } catch (e) {
        log.error("epoch failed", { epoch: input.epoch, error: errText(e) });
      }
    }
  }

  /** The last prepared file of an epoch that has no live root yet. */
  async #draft(epoch: number, cancelledRoot: string | undefined): Promise<EpochDocument | null> {
    const rows = await this.o.db.select().from(t.epochDocuments).where(eq(t.epochDocuments.epoch, epoch)).orderBy(desc(t.epochDocuments.createdAt));
    return (rows.find((r) => r.root !== cancelledRoot)?.document as EpochDocument | undefined) ?? null;
  }
}

export type EpochFile = { document: EpochDocument; status: "posted" | "cancelled" | "unsigned" };
export async function readEpochFile(db: Database, epoch: number): Promise<EpochFile | null> {
  const [[posted], docs] = await Promise.all([
    db.select().from(t.epochs).where(eq(t.epochs.epoch, epoch)),
    db.select().from(t.epochDocuments).where(eq(t.epochDocuments.epoch, epoch)).orderBy(desc(t.epochDocuments.createdAt)),
  ]);
  const doc = (posted && !posted.cancelled ? docs.find((d) => d.root === posted.root) : docs.find((d) => d.root !== posted?.root)) ?? docs[0];
  if (!doc) return null;
  return { document: doc.document as EpochDocument, status: doc.root !== posted?.root ? "unsigned" : posted.cancelled ? "cancelled" : "posted" };
}
