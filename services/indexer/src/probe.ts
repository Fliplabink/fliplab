import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Hex } from "viem";
import { z } from "zod";
import type { Database } from "./db.js";
import { verifyEpochDocument } from "./epoch-document.js";
import { errText, silentLogger, type Logger } from "./log.js";
import { safeGetJson } from "./safe-fetch.js";
import * as t from "./schema.js";

const clean = (max: number) => z.string().max(max).transform((s) => s.replaceAll("\u0000", "").toWellFormed());
const infoSchema = z.object({
  miner: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  demo: z.boolean(),
  demoLabel: clean(200).optional(),
  models: z.array(z.object({
    modelId: clean(100), modelHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    contextLength: z.number().int().positive().optional(), toolCalls: z.boolean().optional(),
  })).max(200),
});

export type ProbeOptions = { db: Database; allowPrivate: boolean; log?: Logger; now?: () => number };
const wallClock = () => Math.floor(Date.now() / 1000);

/**
 * Asks each registered miner for GET /info. The answer is the miner's own claim: it can add a demo label and a
 * "reported" last-seen time, it never changes anything derived from the chain.
 */
export async function probeMiners(o: ProbeOptions & { onlyNew?: boolean }): Promise<number> {
  const { db, allowPrivate, log = silentLogger, now = wallClock } = o;
  const rows = await db.select({ address: t.miners.address, endpoint: t.miners.endpoint }).from(t.miners)
    .leftJoin(t.probes, eq(t.probes.address, t.miners.address))
    .where(and(eq(t.miners.left, false), o.onlyNew ? or(isNull(t.probes.address), ne(t.probes.endpoint, t.miners.endpoint)) : undefined));
  let next = 0;
  let ok = 0;
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, async () => {
    for (let i = next++; i < rows.length; i = next++) {
      const { address, endpoint } = rows[i]!;
      try {
        const info = infoSchema.parse(await safeGetJson(`${endpoint.replace(/\/+$/, "")}/info`, { allowPrivate }));
        if (info.miner.toLowerCase() !== address) throw new Error("Endpoint answers for another miner");
        const row = {
          endpoint, demo: info.demo, demoLabel: info.demoLabel ?? null, lastSeen: now(), checkedAt: now(), error: null,
          models: info.models.map((m) => ({
            modelId: m.modelId, modelHash: m.modelHash.toLowerCase(), contextLength: m.contextLength ?? null, toolCalls: m.toolCalls ?? null,
          })),
        };
        await db.insert(t.probes).values({ address, ...row }).onConflictDoUpdate({ target: t.probes.address, set: row });
        ok++;
      } catch (e) {
        // Keep the last known demo flag and last-seen time: an unreachable demo miner is still a demo miner.
        const row = { endpoint, checkedAt: now(), error: e instanceof z.ZodError ? "Invalid /info answer" : errText(e) };
        await db.insert(t.probes).values({ address, ...row }).onConflictDoUpdate({ target: t.probes.address, set: row });
        log.info("miner probe failed", { miner: address, error: row.error });
      }
    }
  }));
  return ok;
}

/** Fetches allocation files that are not stored yet and keeps only those that match the on-chain root. */
export async function fetchEpochDocuments(o: ProbeOptions): Promise<number> {
  const { db, allowPrivate, log = silentLogger, now = wallClock } = o;
  const rows = await db.select({ epoch: t.epochs.epoch, root: t.epochs.root, uri: t.epochs.uri }).from(t.epochs)
    .leftJoin(t.epochDocuments, and(eq(t.epochDocuments.epoch, t.epochs.epoch), eq(t.epochDocuments.root, t.epochs.root)))
    .where(isNull(t.epochDocuments.epoch)).orderBy(t.epochs.epoch).limit(20);
  let stored = 0;
  for (const r of rows) {
    try {
      const document = verifyEpochDocument(await safeGetJson(r.uri, { allowPrivate, maxBytes: 32 * 1024 * 1024, timeoutMs: 20_000 }), r);
      await storeEpochDocument(db, document, now());
      stored++;
    } catch (e) {
      log.warn("epoch file not usable", { epoch: r.epoch, error: e instanceof z.ZodError ? "Invalid format" : errText(e) });
    }
  }
  return stored;
}

export async function storeEpochDocument(db: Database, d: { epoch: number; root: string }, at = wallClock()): Promise<void> {
  await db.insert(t.epochDocuments).values({ epoch: d.epoch, root: d.root.toLowerCase() as Hex, document: d, createdAt: at })
    .onConflictDoUpdate({ target: [t.epochDocuments.epoch, t.epochDocuments.root], set: { document: d } });
}
