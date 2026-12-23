import { localIds } from "@infer/config";
import { assertChainId, createChainClient, createLogger, loadDeployment, openIndexDb, type DbHandle, type Logger } from "@infer/indexer";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { createChainReads } from "./chain-reads.js";
import { corsOrigins, serviceUrls, type ApiEnv } from "./env.js";

export type ApiService = { app: FastifyInstance; stop(): Promise<void> };
export async function createApiService(env: ApiEnv, deps: { handle?: DbHandle; log?: Logger } = {}): Promise<ApiService> {
  const log = deps.log ?? createLogger("api");
  const deployment = loadDeployment(env.DEPLOYMENTS_JSON, env.CHAIN_ID);
  const client = createChainClient(env);
  await assertChainId(client, env.CHAIN_ID);
  // The indexer owns the schema; this service only reads.
  const handle = deps.handle ?? (await openIndexDb(env.DATABASE_URL, { migrate: false }));
  if (!env.TRUST_PROXY_HOPS && !localIds.includes(env.CHAIN_ID)) log.warn("TRUST_PROXY_HOPS is 0: behind a proxy every caller shares one rate limit");
  const app = await buildApp({
    db: handle.db, chain: createChainReads(client, deployment), chainId: env.CHAIN_ID, corsOrigin: corsOrigins(env.CORS_ORIGIN),
    rateLimitPerMin: env.RATE_LIMIT_PER_MIN, trustProxyHops: env.TRUST_PROXY_HOPS, status: { services: serviceUrls(env) }, log,
  });
  return { app, stop: async () => { await app.close(); if (!deps.handle) await handle.close(); } };
}
