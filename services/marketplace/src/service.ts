import { localIds } from "@infer/config";
import { fileURLToPath } from "node:url";
import { assertChainId, createChainClient, createLogger, loadDeployment, openDb, type DbHandle, type Logger } from "@infer/indexer";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { createMarketChain } from "./chain.js";
import { corsOrigins, type MarketEnv } from "./env.js";

/** Opens the marketplace database and applies its migrations. It has its own tables and migration log, so it can share a server with the index. */
export async function openMarketDb(url: string): Promise<DbHandle> {
  const h = await openDb(url);
  await h.migrate(fileURLToPath(new URL("../drizzle", import.meta.url)), "migrations_marketplace");
  return h;
}

export type MarketService = { app: FastifyInstance; stop(): Promise<void> };
export async function createMarketService(env: MarketEnv, deps: { log?: Logger } = {}): Promise<MarketService> {
  const log = deps.log ?? createLogger("marketplace");
  const deployment = loadDeployment(env.DEPLOYMENTS_JSON, env.CHAIN_ID);
  const client = createChainClient(env);
  await assertChainId(client, env.CHAIN_ID);
  const handle = await openMarketDb(env.DATABASE_URL);
  if (!env.TRUST_PROXY_HOPS && !localIds.includes(env.CHAIN_ID)) log.warn("TRUST_PROXY_HOPS is 0: behind a proxy every caller shares one rate limit");
  const app = await buildApp({
    db: handle.db, chain: createMarketChain(client, deployment), moderators: env.MARKETPLACE_MODERATOR_KEYS, corsOrigin: corsOrigins(env.CORS_ORIGIN),
    rateLimitPerMin: env.RATE_LIMIT_PER_MIN, postsPerMin: env.POSTS_PER_MIN, messagesPerMinute: env.POSTS_PER_MIN, socketsPerIp: env.SOCKETS_PER_IP,
    trustProxyHops: env.TRUST_PROXY_HOPS, log,
  });
  return { app, stop: async () => { await app.close(); await handle.close(); } };
}
