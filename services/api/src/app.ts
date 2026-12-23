import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { createLogger, errText, type Database, type Logger } from "@infer/indexer";
import Fastify, { type FastifyInstance } from "fastify";
import { BaseError } from "viem";
import type { ChainReads } from "./chain-reads.js";
import { buildOpenApi } from "./openapi.js";
import { ApiError, createRoutes, type StatusOptions } from "./routes.js";
import { createViews } from "./views.js";

export const VERSION = "0.1.0";
export type ApiOptions = {
  db: Database; chain: ChainReads; chainId: number; corsOrigin: true | string[]; rateLimitPerMin: number; trustProxyHops?: number;
  status?: StatusOptions; log?: Logger;
  /** Check every response against its schema and fail loudly. On in tests; costs time on every request. */
  validateResponses?: boolean;
};

export async function buildApp(o: ApiOptions): Promise<FastifyInstance> {
  const log = o.log ?? createLogger("api");
  // Request logging stays off: addresses and IPs in access logs would link people to wallets.
  const hops = o.trustProxyHops ?? 0;
  const app = Fastify({ logger: false, trustProxy: hops ? (_address: string, hop: number) => hop < hops : false, bodyLimit: 1024 });
  await app.register(cors, { origin: o.corsOrigin, methods: ["GET", "HEAD"], maxAge: 3600 });
  await app.register(rateLimit, {
    max: o.rateLimitPerMin, timeWindow: 60_000, allowList: (req) => req.url === "/health",
    errorResponseBuilder: () => new ApiError(429, "rate_limited", "Too many requests, try again in a minute"),
  });

  app.setErrorHandler((e: Error & { statusCode?: number }, _req, reply) => {
    if (e instanceof ApiError) return reply.code(e.status).send({ error: { code: e.code, message: e.message } });
    if (e instanceof BaseError) {
      log.warn("chain read failed", { error: errText(e) });
      return reply.code(502).send({ error: { code: "chain_unavailable", message: "The chain could not be read right now" } });
    }
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: "bad_request", message: e.message } });
    log.error("request failed", { error: errText(e) });
    return reply.code(500).send({ error: { code: "internal", message: "Internal error" } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "not_found", message: "No such route" } }));

  const routes = createRoutes(createViews(o.db, o.chain, o.chainId), o.chain, o.status ?? { services: [] });
  for (const r of routes)
    app.get(r.path, async (req, reply) => {
      const params = r.params.safeParse(req.params);
      const query = r.query.safeParse(req.query);
      const issue = params.error?.issues[0] ?? query.error?.issues[0];
      if (!params.success || !query.success) throw new ApiError(400, "invalid_parameter", `${issue?.path.join(".")}: ${issue?.message}`);
      const body = await r.handler(params.data, query.data);
      if (o.validateResponses) r.response.parse(body);
      reply.header("cache-control", "public, max-age=2");
      return body;
    });

  const openapi = buildOpenApi(routes, VERSION);
  app.get("/v1/openapi.json", async () => openapi);
  app.get("/health", async () => ({ ok: true, service: "api", version: VERSION }));
  return app;
}
