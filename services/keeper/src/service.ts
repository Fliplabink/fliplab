import { assertChainId, createChainClient, createLogger, errText, loadDeployment, openIndexDb, schema as t, type DbHandle, type Logger } from "@infer/indexer";
import { desc } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { privateKeyToAccount } from "viem/accounts";
import { collectActions } from "./actions.js";
import type { KeeperEnv } from "./env.js";
import { EpochRunner, readEpochFile } from "./epochs.js";
import { Executor } from "./executor.js";

export const VERSION = "0.1.0";
export type KeeperService = {
  app: FastifyInstance;
  /** One pass over due actions. */ tick(): Promise<void>;
  /** One pass over reward epochs. */ epochTick(): Promise<void>;
  start(): void; stop(): Promise<void>;
};

/** Reads the index database, so an indexer has to run against the same DATABASE_URL (same process for PGlite). */
export async function createKeeperService(env: KeeperEnv, deps: { handle?: DbHandle; log?: Logger } = {}): Promise<KeeperService> {
  const log = deps.log ?? createLogger("keeper");
  const deployment = loadDeployment(env.DEPLOYMENTS_JSON, env.CHAIN_ID);
  const client = createChainClient(env);
  await assertChainId(client, env.CHAIN_ID);
  const handle = deps.handle ?? (await openIndexDb(env.DATABASE_URL, { migrate: false }));
  const { db } = handle;
  const keeper = privateKeyToAccount(env.KEEPER_PRIVATE_KEY);
  const rewardSigner = env.REWARD_SIGNER_KEY ? privateKeyToAccount(env.REWARD_SIGNER_KEY) : null;
  const executor = new Executor({ client, deployment, log });
  const epochs = new EpochRunner({
    db, client, deployment, executor, log, keeper, rewardSigner, publicUrl: env.KEEPER_PUBLIC_URL, neutralFunders: env.NEUTRAL_FUNDERS, releaseWhenEmpty: env.RELEASE_WHEN_EMPTY, explorerApi: env.EXPLORER_API_URL,
  });

  const startedAt = Date.now();
  let lastTickAt: number | null = null;
  const balances = new Map<string, bigint>();
  const roles = [{ role: "keeper", address: keeper.address }, ...(rewardSigner ? [{ role: "rewardSigner", address: rewardSigner.address }] : [])];
  const checkBalances = async () => {
    for (const { role, address } of roles) {
      const b = await client.getBalance({ address });
      balances.set(role, b);
      if (b < env.MIN_BALANCE_WEI) log.warn("low ETH balance", { role, address, balanceWei: b.toString(), minimumWei: env.MIN_BALANCE_WEI.toString() });
    }
  };

  const app = Fastify({ logger: false });
  app.setErrorHandler((e, _req, reply) => {
    log.error("request failed", { error: errText(e) });
    return reply.code(500).send({ error: { code: "internal", message: "Internal error" } });
  });
  app.get("/health", async (_req, reply) => {
    // A restart does not refill a wallet, so only a keeper that has stopped working is unhealthy. The rest is an alert.
    const ok = Date.now() - (lastTickAt ?? startedAt) <= Math.max(300_000, env.POLL_INTERVAL_MS * 10);
    const low = roles.filter((r) => (balances.get(r.role) ?? env.MIN_BALANCE_WEI) < env.MIN_BALANCE_WEI).map((r) => `low_balance:${r.role}`);
    if (!ok) reply.code(503);
    return { ok, service: "keeper", version: VERSION, alerts: [...low, ...epochs.alerts, ...(ok ? [] : ["stale"])], accounts: roles, postsRoots: rewardSigner !== null };
  });
  app.get<{ Params: { epoch: string } }>("/epochs/:epoch", async (req, reply) => {
    const file = /^\d{1,9}$/.test(req.params.epoch) ? await readEpochFile(db, Number(req.params.epoch)) : null;
    if (!file) return reply.code(404).send({ error: { code: "not_found", message: "No allocation file for this epoch" } });
    reply.header("x-infer-epoch-status", file.status).header("access-control-allow-origin", "*").header("access-control-expose-headers", "x-infer-epoch-status");
    return file.document;
  });
  app.get("/epochs", async (_req, reply) => {
    const rows = await db.selectDistinct({ epoch: t.epochDocuments.epoch }).from(t.epochDocuments).orderBy(desc(t.epochDocuments.epoch)).limit(30);
    const items = await Promise.all(rows.map(async ({ epoch }) => {
      const f = (await readEpochFile(db, epoch))!;
      return { epoch, status: f.status, root: f.document.root, total: f.document.total, excluded: f.document.excluded.length };
    }));
    reply.header("access-control-allow-origin", "*");
    return { items, nextCursor: null };
  });

  const abort = new AbortController();
  /** Both loops share the keeper's nonce sequence, so they never run at the same time. */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = (fn: () => Promise<void>): Promise<void> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const tick = () => exclusive(async () => {
    await checkBalances();
    const { timestamp } = await client.getBlock();
    const actions = await collectActions(db, Number(timestamp), { keeper: keeper.address.toLowerCase() as `0x${string}`, withdraw: env.KEEPER_WITHDRAW });
    if (actions.length) {
      const r = await executor.runAll(actions, keeper);
      if (r.sent || r.failed) log.info("pass finished", { due: actions.length, ...r });
    }
    lastTickAt = Date.now();
  });
  const epochTick = () => exclusive(() => epochs.run());

  const loops: Promise<void>[] = [];
  const loop = async (name: string, fn: () => Promise<void>, ms: number) => {
    while (!abort.signal.aborted) {
      await fn().catch((e) => log.error(`${name} failed`, { error: errText(e) }));
      if (abort.signal.aborted) return;
      await new Promise<void>((r) => {
        const done = () => { clearTimeout(timer); abort.signal.removeEventListener("abort", done); r(); };
        const timer = setTimeout(done, ms);
        abort.signal.addEventListener("abort", done);
      });
    }
  };
  return {
    app, tick, epochTick,
    start() { loops.push(loop("tick", tick, env.POLL_INTERVAL_MS), loop("epoch tick", epochTick, env.EPOCH_INTERVAL_MS)); },
    async stop() {
      abort.abort();
      await Promise.all(loops);
      await app.close();
      if (!deps.handle) await handle.close();
    },
  };
}
