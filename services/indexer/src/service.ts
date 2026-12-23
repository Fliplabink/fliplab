import { localIds } from "@infer/config";
import { abis } from "@infer/protocol";
import Fastify, { type FastifyInstance } from "fastify";
import { assertChainId, createChainClient } from "./chain.js";
import { openIndexDb, type DbHandle } from "./db.js";
import type { AbiMap } from "./decode.js";
import { loadDeployment, type IndexerEnv } from "./env.js";
import { Indexer } from "./indexer.js";
import { createLogger, errText, type Logger } from "./log.js";
import { fetchEpochDocuments, probeMiners } from "./probe.js";
import * as t from "./schema.js";

export const VERSION = "0.1.0";
export const contractAbis = abis as unknown as AbiMap;

/** The first sync can take hours. It is healthy as long as ranges keep being stored; `ready` tells when it has caught up. */
export function syncHealth(o: { now: number; startedAt: number; progressAt: number | null; lastTickAt: number | null; limit: number }) {
  const ok = o.now - (o.progressAt ?? o.startedAt) <= o.limit;
  return { ok, ready: ok && o.lastTickAt !== null, syncing: o.lastTickAt === null };
}

export type IndexerService = { app: FastifyInstance; indexer: Indexer; handle: DbHandle; start(): void; stop(): Promise<void> };

/** Pass `handle` to share one database connection with other services in the same process (needed for PGlite). */
export async function createIndexerService(env: IndexerEnv, deps: { handle?: DbHandle; log?: Logger } = {}): Promise<IndexerService> {
  const log = deps.log ?? createLogger("indexer");
  const deployment = loadDeployment(env.DEPLOYMENTS_JSON, env.CHAIN_ID);
  const client = createChainClient(env);
  await assertChainId(client, env.CHAIN_ID);
  const handle = deps.handle ?? (await openIndexDb(env.DATABASE_URL));
  const { db } = handle;
  const local = localIds.includes(env.CHAIN_ID);
  const indexer = new Indexer({
    db, client, deployment, abis: contractAbis, startBlock: env.START_BLOCK, confirmDepth: env.CONFIRM_DEPTH ?? (local ? 0 : 20),
    maxRange: env.MAX_BLOCK_RANGE, log,
  });
  await indexer.init();

  const startedAt = Date.now();
  let lastTickAt: number | null = null;
  let lastHead: number | null = null;
  const app = Fastify({ logger: false });
  app.get("/health", async (_req, reply) => {
    const [s] = await db.select().from(t.syncState);
    const state = syncHealth({ now: Date.now(), startedAt, progressAt: indexer.progressAt, lastTickAt, limit: Math.max(60_000, env.POLL_INTERVAL_MS * 10) });
    if (!state.ok) reply.code(503);
    return {
      ...state, service: "indexer", version: VERSION, chainId: env.CHAIN_ID, head: lastHead,
      indexedBlock: s?.indexedBlock ?? null, confirmedBlock: s?.confirmedBlock ?? null, reorgs: s?.reorgs ?? 0,
    };
  });

  const abort = new AbortController();
  const running: Promise<unknown>[] = [];
  let probing: Promise<unknown> | null = null;
  const probe = (onlyNew: boolean) => {
    probing ??= (async () => {
      await probeMiners({ db, allowPrivate: local, log, onlyNew });
      if (!onlyNew) await fetchEpochDocuments({ db, allowPrivate: local, log });
    })().catch((e) => log.error("probe failed", { error: errText(e) })).finally(() => { probing = null; });
    return probing;
  };
  let timer: NodeJS.Timeout | undefined;

  return {
    app, indexer, handle,
    start() {
      running.push(indexer.run(abort.signal, env.POLL_INTERVAL_MS, (r) => {
        lastTickAt = Date.now();
        lastHead = r.head;
        if (r.newEvents) void probe(true);
      }));
      void probe(false);
      timer = setInterval(() => void probe(false), env.PROBE_INTERVAL_MS);
    },
    async stop() {
      abort.abort();
      clearInterval(timer);
      await Promise.all(running);
      await probing;
      await app.close();
      if (!deps.handle) await handle.close();
    },
  };
}
