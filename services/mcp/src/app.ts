import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { isAddressHex, isHash, sameHex, type MinerDetail, type MinerSummary, type ModelItem, type NetworkStats, type Page, type WorkDetail } from "@infer/protocol";
import { z } from "zod";
import { DocIndex, excerpt } from "./docs.js";
import type { Env } from "./env.js";

export { loadEnv, type Env } from "./env.js";
export { DocIndex } from "./docs.js";
export const VERSION = "0.1.0";

/** A failure whose text is safe and useful to return to the model. */
class ToolError extends Error {}

export class ApiClient {
  constructor(private readonly base: string) {}
  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(path, this.base);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    } catch {
      throw new ToolError("The network data service is not reachable right now.");
    }
    if (res.status === 404) throw new ToolError("Not found.");
    if (!res.ok) throw new ToolError(`The network data service answered with status ${res.status}.`);
    return (await res.json()) as T;
  }
  async all<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page: Page<T> = await this.get<Page<T>>(path, { limit: "100", ...(cursor ? { cursor } : {}) });
      out.push(...page.items);
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return out;
  }
}

const address = z.string().refine(isAddressHex, "must be a 0x address");
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const PRICE_UNIT = "Smallest token units per 1,000,000 tokens (the token has 18 decimals).";

export function createMcpServer(api: ApiClient, docs: DocIndex, siteUrl?: string): McpServer {
  const server = new McpServer(
    { name: "infer", version: VERSION },
    { instructions: "Read-only data about an inference network and its documentation. These tools never run inference and never spend tokens. Demo miners are marked demo: true. Verification is by sampled spot checks." },
  );
  const answer = async (fn: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: e instanceof ToolError ? e.message : "The request failed." }] };
    }
  };

  server.registerTool("list_models", { title: "List models", description: "Models served by active miners, with lowest prices, context length and tool-call support.", inputSchema: {}, annotations: readOnly },
    () => answer(async () => ({ priceUnit: PRICE_UNIT, models: await api.all<ModelItem>("/v1/models") })));

  server.registerTool("get_prices", {
    title: "Get prices", description: "Prices per million input and output tokens for one model, for every active miner that serves it.",
    inputSchema: { model: z.string().min(1).max(200).describe("Model id or model hash from list_models") }, annotations: readOnly,
  }, ({ model }) => answer(async () => {
    const found = (await api.all<ModelItem>("/v1/models")).filter((m) => m.modelId === model || sameHex(m.modelHash, model));
    if (!found.length) throw new ToolError("No active miner serves this model. Call list_models for the current list.");
    const miners = await api.all<MinerSummary>("/v1/miners");
    return {
      priceUnit: PRICE_UNIT,
      models: found.map((f) => ({
        modelId: f.modelId, modelHash: f.modelHash, known: f.known,
        miners: miners
          .filter((m) => m.state === "Active" && !m.suspended)
          .flatMap((m) => m.models.filter((l) => sameHex(l.modelHash, f.modelHash)).map((l) => ({ miner: m.address, demo: m.demo, tier: m.tier, priceInPerM: l.priceInPerM, priceOutPerM: l.priceOutPerM })))
          .sort((a, b) => Number(BigInt(a.priceOutPerM) - BigInt(b.priceOutPerM)) || a.miner.localeCompare(b.miner)),
      })),
    };
  }));

  server.registerTool("get_miner", { title: "Get miner", description: "Status, stake, models, audit record, recent work and disputes of one miner.", inputSchema: { address: address.describe("Miner address") }, annotations: readOnly },
    ({ address: a }) => answer(() => api.get<MinerDetail>(`/v1/miners/${a}`)));

  server.registerTool("get_session", {
    title: "Get session or channel", description: "On-chain record of a session or payment channel: status, proof commitments, payment split, audits and disputes. Prompts and answers are not included.",
    inputSchema: { id: z.string().refine(isHash, "must be a 32-byte hex id").describe("Session id or channel id") }, annotations: readOnly,
  }, ({ id }) => answer(() => api.get<WorkDetail>(`/v1/sessions/${id}`)));

  server.registerTool("get_network_stats", { title: "Get network statistics", description: "Network totals read from indexed on-chain events.", inputSchema: {}, annotations: readOnly },
    () => answer(() => api.get<NetworkStats>("/v1/stats")));

  server.registerTool("search_docs", {
    title: "Search documentation", description: "Searches the project documentation and returns matching sections.",
    inputSchema: { query: z.string().min(2).max(300), limit: z.number().int().min(1).max(20).default(5) }, annotations: readOnly,
  }, ({ query, limit }) => answer(async () => {
    if (!docs.sections.length) throw new ToolError("No documentation is installed on this server.");
    return {
      results: docs.search(query, limit).map((h) => {
        const path = `/docs${h.path ? `/${h.path}` : ""}${h.anchor ? `#${h.anchor}` : ""}`;
        return { title: h.title, section: h.heading, url: siteUrl ? new URL(path, siteUrl).href : path, text: excerpt(h.text, query) };
      }),
    };
  }));
  return server;
}

export async function buildApp({ env, docs, logger = false }: { env: Pick<Env, "API_URL" | "RATE_LIMIT_PER_MIN"> & Partial<Pick<Env, "SITE_URL" | "TRUST_PROXY_HOPS">>; docs: DocIndex; logger?: boolean }): Promise<FastifyInstance> {
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  const app = Fastify({
    logger: logger ? { level: "info", serializers: { req: (r: FastifyRequest) => ({ method: r.method, route: r.routeOptions?.url }), res: (r) => ({ statusCode: r.statusCode }) } } : false,
    bodyLimit: 256 * 1024,
    trustProxy: hops ? (_address: string, hop: number) => hop < hops : false,
  });
  const api = new ApiClient(env.API_URL);
  // Public, read-only and without credentials, so any origin may call it.
  await app.register(cors, { origin: "*", methods: ["POST"], allowedHeaders: ["content-type", "accept", "mcp-protocol-version", "mcp-session-id"], exposedHeaders: ["mcp-protocol-version"] });
  await app.register(rateLimit, {
    global: true, max: env.RATE_LIMIT_PER_MIN, timeWindow: 60_000,
    errorResponseBuilder: (_r, ctx) => Object.assign(new Error(`Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} s`), { statusCode: 429, code: "rate_limited" }),
  });
  app.setErrorHandler((err, _req, reply) => {
    const e = err as Error & { statusCode?: number; code?: string };
    const status = e.statusCode ?? 500;
    if (status >= 500) app.log.error({ name: e.name }, "request failed");
    return reply.status(status).send({ error: status < 500 ? { code: e.code === "rate_limited" ? e.code : "invalid_request", message: e.message } : { code: "internal_error", message: "Internal error" } });
  });

  app.get("/health", { config: { rateLimit: false } }, async () => ({ ok: true, service: "mcp", version: VERSION }));
  // Stateless: each request gets its own server, so nothing is kept between callers.
  app.post("/mcp", async (req, reply) => {
    const server = createMcpServer(api, docs, env.SITE_URL);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.once("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    reply.hijack();
    // hijack skips Fastify's header step, so the CORS header is set on the raw response.
    reply.raw.setHeader("access-control-allow-origin", "*");
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  for (const method of ["GET", "DELETE"] as const)
    app.route({ method, url: "/mcp", handler: async (_req, reply) => reply.status(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "This server is stateless: use POST" }, id: null }) });
  return app;
}
