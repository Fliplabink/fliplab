import { localIds } from "@infer/config";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { canonicalHash, isAddressHex, parseUint, protocolDomain, sameHex, toWire, ZERO_ADDRESS, type Hex, type Json } from "@infer/protocol";
import { z, ZodError } from "zod";
import { Catalog, type CatalogMiner, type CatalogModel } from "./catalog.js";
import type { ChainSource, Work } from "./chain.js";
import type { Env } from "./env.js";
import { errorBody, HttpError } from "./errors.js";
import { authSchema, Forwarder, hashSchema, readPaymentHeaders, stateSchema, uintSchema, type Served } from "./forward.js";
import { KEY_PREFIX, KeyStore, KeyStoreFull, MAX_REGISTRATION_SECONDS, MinuteLimiter, type KeyRecord } from "./keys.js";
import { addressSchema, buildSession, sessionBody } from "./sessions.js";
import { COMMENT, formatSse, parseSse } from "./sse.js";
import { EndpointError, readBody, type Resolver } from "./ssrf.js";
import { anthropicToOpenAI, AnthropicStream, COUNT_METHOD, estimateTokens, openAIToAnthropic, TranslateError, type JsonObject } from "./translate.js";

export { loadEnv, type Env } from "./env.js";
export { ChainReader, makeClient, type ChainSource, type OnChainMiner, type OpenRequest, type Work } from "./chain.js";

export const VERSION = "0.1.0";
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Not in SPEC section 4: heartbeats kept by the gateway only, never sent on chain. */
export const heartbeatTypes = { Heartbeat: [{ name: "miner", type: "address" }, { name: "load", type: "uint256" }, { name: "sentAt", type: "uint64" }] } as const;
export const KEY_PURPOSE = "gateway-key";

const matchBody = z
  .object({
    model: z.string().max(200).optional(), modelHash: hashSchema.optional(), inputTokens: z.number().int().nonnegative().default(1000),
    outputTokens: z.number().int().nonnegative().default(1000), maxPriceInPerM: uintSchema.optional(), maxPriceOutPerM: uintSchema.optional(),
    maxLatencyMs: z.number().positive().optional(), tier: z.enum(["SOFT", "HARD"]).optional(), allowDemo: z.boolean().optional(),
    exclude: z.array(addressSchema).max(100).default([]), limit: z.number().int().min(1).max(50).default(10),
  })
  .strict();
const keyBody = z.object({ request: z.object({ purpose: z.literal(KEY_PURPOSE), channelId: hashSchema }).strict(), auth: authSchema }).strict();
const heartbeatBody = z.object({ miner: addressSchema, load: uintSchema, sentAt: z.number().int().positive(), signature: z.string().regex(/^0x([0-9a-fA-F]{2}){1,2048}$/) }).strict();
const turnBody = z.object({ request: z.record(z.string(), z.unknown()), auth: authSchema, state: stateSchema.optional() }).strict();

export type AppOptions = {
  env: Pick<Env, "chain" | "deployment" | "RATE_LIMIT_PER_MIN" | "MAX_BODY_BYTES" | "UPSTREAM_TIMEOUT_MS" | "REFRESH_SECONDS"> &
    Partial<Pick<Env, "CORS_ORIGIN" | "TRUST_PROXY_HOPS" | "API_URL" | "GATEWAY_STATE_DIR" | "GATEWAY_SIGNER_KEY">>;
  chain: ChainSource;
  resolver?: Resolver;
  known?: ConstructorParameters<typeof Catalog>[0]["known"];
  logger?: boolean | { write(line: string): void };
};

export async function buildApp({ env, chain, resolver, known, logger = false }: AppOptions): Promise<FastifyInstance> {
  const local = localIds.includes(env.chain.id);
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  const app = Fastify({
    // Only method, route pattern, status and time are logged: no bodies, no headers, no addresses of callers.
    logger: logger ? { level: "info", ...(logger === true ? {} : { stream: logger }), serializers: { req: (r: FastifyRequest) => ({ method: r.method, route: r.routeOptions?.url }), res: (r) => ({ statusCode: r.statusCode }) } } : false,
    bodyLimit: env.MAX_BODY_BYTES,
    trustProxy: hops ? (_address: string, hop: number) => hop < hops : false,
  });
  const policy = { local };
  const catalog = new Catalog({
    chain, policy, resolver, known, refreshSeconds: env.REFRESH_SECONDS, apiUrl: env.API_URL,
    onError: (what, e) => app.log.warn(`${what} failed: ${e instanceof Error ? e.name : "error"}`),
  });
  const keys = new KeyStore(env.GATEWAY_STATE_DIR);
  const perKey = new MinuteLimiter(env.RATE_LIMIT_PER_MIN);
  const limit = (id: string) => {
    const wait = perKey.take(id);
    if (wait) throw new HttpError(429, "rate_limited", `Too many requests. Try again in ${wait} s`, { retryAfter: wait });
  };
  const forwarder = new Forwarder({
    chain, policy, resolver, timeoutMs: env.UPSTREAM_TIMEOUT_MS, limit: (id) => limit(`channel:${id}`),
    endpointOf: async (miner) => {
      const cached = (await catalog.miners()).find((m) => sameHex(m.address, miner)) ?? (await chain.miner(miner));
      if (!cached?.endpoint) throw new HttpError(502, "miner_unreachable", "The miner has no endpoint on chain");
      return cached.endpoint;
    },
  });
  const defaultAllowDemo = env.chain.testnet === true;

  await app.register(cors, {
    origin: env.CORS_ORIGIN ? env.CORS_ORIGIN.split(",").map((s) => s.trim()) : false,
    methods: ["GET", "POST"],
    exposedHeaders: ["x-infer-miner", "x-infer-channel", "retry-after"],
  });
  await app.register(rateLimit, {
    global: true, max: env.RATE_LIMIT_PER_MIN, timeWindow: 60_000,
    errorResponseBuilder: (_req, ctx) => new HttpError(429, "rate_limited", `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} s`),
  });
  if (env.GATEWAY_SIGNER_KEY) app.log.warn("GATEWAY_SIGNER_KEY is set but transaction relay is not offered; the key is unused");

  const anthropic = (req: FastifyRequest) => req.url.startsWith("/v1/messages");
  app.setErrorHandler((err, req, reply) => {
    let status = 500;
    let code = "internal_error";
    let message = "Internal error";
    let extra: Record<string, unknown> = {};
    if (err instanceof HttpError) ({ status, code, message, extra } = err);
    else if (err instanceof ZodError) [status, code, message] = [400, "invalid_request", err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")];
    else if (err instanceof TranslateError) [status, code, message] = [400, "invalid_request", err.message];
    else if (err instanceof EndpointError) [status, code, message] = [err.code === "miner_timeout" ? 504 : 502, err.code, err.message];
    else if (typeof (err as { statusCode?: unknown }).statusCode === "number" && (err as { statusCode: number }).statusCode < 500) {
      const e = err as Error & { statusCode: number };
      [status, code, message] = [e.statusCode, e.statusCode === 413 ? "body_too_large" : "invalid_request", e.message];
    } else app.log.error({ name: err instanceof Error ? err.name : "unknown" }, "request failed"); // the message could quote input
    if (typeof extra.retryAfter === "number") {
      reply.header("retry-after", extra.retryAfter);
      extra = {};
    }
    return reply.status(status).send(errorBody(anthropic(req) ? "anthropic" : "openai", status, code, message, extra));
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send(errorBody(anthropic(req) ? "anthropic" : "openai", 404, "not_found", "No such route")));

  /** Finds and rate-limits a gateway key. Other bearer values are ignored: many clients insist on sending one. */
  function useKey(req: FastifyRequest): KeyRecord | null {
    const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const apiKey = req.headers["x-api-key"];
    const key = [bearer, typeof apiKey === "string" ? apiKey : undefined].find((k) => k?.startsWith(KEY_PREFIX));
    if (!key) return null;
    const rec = keys.find(key);
    if (!rec) throw new HttpError(401, "invalid_api_key", "This API key is unknown or has expired");
    limit(`key:${rec.channelId}`);
    return rec;
  }
  function abortOnClose(reply: FastifyReply): AbortSignal {
    const c = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableEnded) c.abort();
    });
    return c.signal;
  }
  const alternatives = async (w: Work): Promise<CatalogMiner[]> =>
    (await catalog.match({ modelHash: w.modelHash, inputTokens: 1000, outputTokens: 1000, allowDemo: defaultAllowDemo, exclude: [w.miner], limit: 5 })).map((c) => c.miner);

  async function serve(req: FastifyRequest, reply: FastifyReply, request: Json): Promise<Served> {
    const pay = readPaymentHeaders(req.headers, useKey(req)?.channelId ?? null);
    const served = await forwarder.turn(request, pay.calls, { miner: pay.miner, allowFailover: pay.allowFailover, signal: abortOnClose(reply), alternatives });
    reply.header("x-infer-miner", served.work.miner).header("x-infer-channel", served.work.id);
    return served;
  }
  function minerError(body: JsonObject): { code: string; message: string } {
    const e = (typeof body.error === "object" && body.error !== null ? body.error : {}) as JsonObject;
    return { code: typeof e.code === "string" ? e.code.slice(0, 100) : "miner_error", message: typeof e.message === "string" ? e.message.slice(0, 1000) : "Miner refused the request" };
  }
  /** Turns a refusal by the miner into an error of the right shape, keeping `infer` (it carries nextState on 402). */
  async function minerJson(res: IncomingMessage): Promise<JsonObject> {
    const status = res.statusCode ?? 502;
    const text = await readBody(res, MAX_RESPONSE_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(502, "miner_bad_response", "Miner sent an answer that is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(502, "miner_bad_response", "Miner sent an unexpected answer");
    if (status === 200) return body as JsonObject;
    const { code, message } = minerError(body as JsonObject);
    const { infer } = body as JsonObject;
    throw new HttpError(status >= 400 && status < 500 ? status : status === 503 ? 503 : 502, code, message, infer === undefined ? {} : { infer });
  }
  const isStream = (res: IncomingMessage) => res.statusCode === 200 && (res.headers["content-type"] ?? "").startsWith("text/event-stream");
  const sendStream = (reply: FastifyReply, gen: AsyncGenerator<string>) =>
    reply.header("content-type", "text/event-stream; charset=utf-8").header("cache-control", "no-cache, no-transform").header("x-accel-buffering", "no").send(Readable.from(gen, { objectMode: false }));

  async function* openAiStream(res: IncomingMessage, model: string): AsyncGenerator<string> {
    let head: JsonObject = { id: "", created: 0, model };
    let finished = false;
    try {
      for await (const e of parseSse(res)) {
        if (e.event === COMMENT) {
          yield formatSse(e);
          continue;
        }
        if (e.event === "infer") {
          // Extra chunk fields keep clients that read every event as a chunk working.
          const infer = JSON.parse(e.data) as JsonObject;
          yield formatSse({ event: "infer", data: JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [], ...infer }) });
          continue;
        }
        if (e.data === "[DONE]") finished = true;
        else {
          const c = JSON.parse(e.data) as JsonObject;
          if (c.id !== undefined) head = { id: c.id, created: c.created, model: c.model };
        }
        yield formatSse(e);
      }
      if (!finished) throw new Error("ended early");
    } catch {
      yield formatSse({ data: JSON.stringify(errorBody("openai", 502, "miner_bad_response", "The miner's stream ended early")) });
    }
  }
  async function* anthropicStream(res: IncomingMessage, model: string): AsyncGenerator<string> {
    const t = new AnthropicStream(model);
    const out = (events: { event: string; data: JsonObject }[]) => events.map((e) => formatSse({ event: e.event, data: JSON.stringify(e.data) })).join("");
    let finished = false;
    try {
      for await (const e of parseSse(res)) {
        if (e.event === COMMENT) {
          yield formatSse({ event: "ping", data: '{"type":"ping"}' });
          continue;
        }
        if (e.data === "[DONE]") {
          finished = true;
          break;
        }
        const data = JSON.parse(e.data) as JsonObject;
        if (e.event === "infer") t.setInfer(data);
        else if (data.error !== undefined) {
          const { code, message } = minerError(data);
          yield formatSse({ event: "error", data: JSON.stringify(errorBody("anthropic", 502, code, message)) });
          return;
        }
        else {
          const text = out(t.push(data));
          if (text) yield text;
        }
      }
      if (!finished) throw new Error("ended early");
      yield out(t.end());
    } catch {
      yield formatSse({ event: "error", data: JSON.stringify(errorBody("anthropic", 502, "miner_bad_response", "The miner's stream ended early")) });
    }
  }

  // --- catalogue -------------------------------------------------------------------------------------------------
  app.get("/health", { config: { rateLimit: false } }, async () => ({ ok: true, service: "gateway", version: VERSION }));

  const openAiModel = (m: CatalogModel) => ({
    id: m.id, object: "model", created: m.firstListedAt, owned_by: "miners",
    infer: {
      modelHash: m.modelHash, reportedId: m.reportedId, known: m.known, demo: m.demo, miners: m.miners, minPriceInPerM: m.minPriceInPerM.toString(),
      minPriceOutPerM: m.minPriceOutPerM.toString(), contextLength: m.contextLength, toolCalls: m.toolCalls, tiers: m.tiers,
    },
  });
  const anthropicModel = (m: CatalogModel) => ({ type: "model", id: m.id, display_name: m.id, created_at: new Date(m.firstListedAt * 1000).toISOString() });
  app.get("/v1/models", async (req) => {
    const list = await catalog.models();
    if (req.headers["anthropic-version"]) return { data: list.map(anthropicModel), has_more: false, first_id: list[0]?.id ?? null, last_id: list.at(-1)?.id ?? null };
    return { object: "list", data: list.map(openAiModel) };
  });
  app.get<{ Params: { "*": string } }>("/v1/models/*", async (req) => {
    const m = await catalog.findModel(req.params["*"]);
    if (!m) throw new HttpError(404, "model_not_found", "No active miner lists this model");
    return req.headers["anthropic-version"] ? anthropicModel(m) : openAiModel(m);
  });

  const minerView = (m: CatalogMiner) => ({
    address: m.address, endpoint: m.endpoint, tier: m.tier, state: m.state, active: m.active, frozen: m.frozen, suspended: m.suspended, demo: m.demo,
    demoLabel: m.demoLabel, reachable: m.reachable, latencyMs: m.latencyMs, capacityGn: m.capacityGn.toString(), load: (m.reportedLoad ?? m.load).toString(),
    lastSeen: m.lastSeen ? Number(m.lastSeen) : null, reportedLastSeen: m.reportedLastSeen, audits: m.audits,
    models: m.models.map((l) => ({ modelId: catalog.config(l.modelHash)?.modelId ?? l.modelId, modelHash: l.modelHash, priceInPerM: l.priceInPerM.toString(), priceOutPerM: l.priceOutPerM.toString(), ...m.details.get(l.modelHash.toLowerCase() as Hex) })),
  });
  app.get("/v1/miners", async () => ({ items: (await catalog.miners()).map(minerView), nextCursor: null }));

  app.post("/v1/match", async (req) => {
    const b = matchBody.parse(req.body);
    const ref = b.modelHash ?? b.model;
    if (!ref) throw new HttpError(400, "invalid_request", "Send model or modelHash");
    const model = await catalog.findModel(ref);
    if (!model) throw new HttpError(404, "model_not_found", "No active miner lists this model");
    const found = await catalog.match({
      modelHash: model.modelHash, inputTokens: b.inputTokens, outputTokens: b.outputTokens, maxLatencyMs: b.maxLatencyMs, tier: b.tier, exclude: b.exclude, limit: b.limit,
      allowDemo: b.allowDemo ?? defaultAllowDemo,
      ...(b.maxPriceInPerM === undefined ? {} : { maxPriceInPerM: parseUint(b.maxPriceInPerM) }), ...(b.maxPriceOutPerM === undefined ? {} : { maxPriceOutPerM: parseUint(b.maxPriceOutPerM) }),
    });
    if (!found.length) throw new HttpError(404, "no_match", "No reachable miner meets these limits");
    const candidates = found.map((c) => ({
      miner: c.miner.address, endpoint: c.miner.endpoint, tier: c.miner.tier, demo: c.miner.demo, demoLabel: c.miner.demoLabel, latencyMs: c.miner.latencyMs, audits: c.miner.audits,
      priceInPerM: c.priceInPerM.toString(), priceOutPerM: c.priceOutPerM.toString(), estimatedCost: c.estimatedCost.toString(), score: c.score,
    }));
    return { modelId: model.id, modelHash: model.modelHash, miner: candidates[0], candidates };
  });

  // --- sessions, miners' side ------------------------------------------------------------------------------------
  app.post("/v1/sessions", async (req) => buildSession(sessionBody.parse(req.body), env.deployment, catalog));
  app.get<{ Querystring: { miner?: string } }>("/v1/requests/open", async (req) => {
    const { miner } = req.query;
    if (miner !== undefined && !isAddressHex(miner)) throw new HttpError(400, "invalid_request", "miner must be an address");
    let open = await chain.openRequests();
    if (miner) {
      const m = (await catalog.miners()).find((x) => sameHex(x.address, miner)) ?? (await chain.miner(miner));
      const serves = (hash: Hex) => !!m?.active && m.models.some((l) => sameHex(l.modelHash, hash));
      open = open.filter((r) => serves(r.modelHash) && (!r.confidential || m?.tier === "HARD") && (r.preferredMiner === ZERO_ADDRESS || sameHex(r.preferredMiner, miner)));
    }
    return {
      items: open.map((r) => ({
        sessionId: r.sessionId, agent: r.agent, preferredMiner: r.preferredMiner === ZERO_ADDRESS ? null : r.preferredMiner, modelHash: r.modelHash, maxLatencyMs: r.maxLatencyMs,
        flops: r.flops.toString(), confidential: r.confidential, fee: r.fee.toString(), acceptDeadline: Number(r.acceptDeadline), requestCommitment: r.requestCommitment,
      })),
      nextCursor: null,
    };
  });
  app.post("/v1/heartbeat", async (req, reply) => {
    const b = heartbeatBody.parse(req.body);
    const now = Date.now() / 1000;
    if (Math.abs(now - b.sentAt) > 120) throw new HttpError(400, "stale_heartbeat", "sentAt must be within 120 s of now");
    const load = parseUint(b.load);
    const ok = await chain.verifyTyped(
      b.miner,
      { domain: protocolDomain("gateway", { chainId: env.chain.id, contract: env.deployment.contracts.SpendVault }), types: heartbeatTypes, primaryType: "Heartbeat", message: { miner: b.miner, load, sentAt: BigInt(b.sentAt) } },
      b.signature as Hex,
    );
    if (!ok) throw new HttpError(401, "invalid_signature", "The heartbeat is not signed by this miner");
    if (!(await chain.miner(b.miner))) throw new HttpError(403, "not_a_miner", "This address is not a registered miner");
    if (!catalog.heartbeat(b.miner, { load, sentAt: b.sentAt })) throw new HttpError(409, "stale_heartbeat", "A newer heartbeat was already received");
    return reply.status(204).send();
  });

  app.post("/v1/keys", async (req, reply) => {
    const { request, auth } = keyBody.parse(req.body);
    const work = await forwarder.owner(request.channelId, "channel");
    if (!work.open) throw new HttpError(409, "channel_closed", "This channel is not open");
    if (auth.expiresAt > Date.now() / 1000 + MAX_REGISTRATION_SECONDS) throw new HttpError(400, "expiry_too_far", "The signed registration must expire within a day");
    const bodyHash = canonicalHash(request);
    await forwarder.checkAuth(work, { auth }, bodyHash);
    let made: ReturnType<KeyStore["create"]>;
    try {
      made = keys.create({ channelId: work.id, signer: work.signer }, { id: `${work.id}:${String(auth.nonce)}`, expiresAt: auth.expiresAt });
    } catch (e) {
      if (e instanceof KeyStoreFull) throw new HttpError(503, "key_store_full", "No more API keys can be issued now. Calls work without one: send x-infer-channel");
      throw e;
    }
    if (!made) throw new HttpError(409, "already_used", "This signed registration was already used");
    return reply.status(201).header("cache-control", "no-store").send({ key: made.key, channelId: work.id, expiresAt: made.expiresAt });
  });

  // --- completions -----------------------------------------------------------------------------------------------
  const jsonObject = (v: unknown): JsonObject => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HttpError(400, "invalid_request", "Body must be a JSON object");
    return v as JsonObject;
  };
  app.post("/v1/chat/completions", async (req, reply) => {
    const body = jsonObject(req.body);
    if (typeof body.model !== "string" || !Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, "invalid_request", "model and messages are required");
    const { res } = await serve(req, reply, toWire(body));
    if (isStream(res)) return sendStream(reply, openAiStream(res, body.model));
    return minerJson(res);
  });
  app.post("/v1/messages", async (req, reply) => {
    const request = anthropicToOpenAI(req.body);
    const model = String(request.model);
    const { res } = await serve(req, reply, request as Json);
    if (isStream(res)) return sendStream(reply, anthropicStream(res, model));
    return openAIToAnthropic(await minerJson(res), model);
  });
  app.post("/v1/messages/count_tokens", async (req) => {
    // count_tokens bodies have no max_tokens; it does not change the count.
    const request = anthropicToOpenAI({ ...jsonObject(req.body), max_tokens: 1 });
    return { input_tokens: estimateTokens(request), estimate: true, method: COUNT_METHOD };
  });

  // --- same paths as the miner -----------------------------------------------------------------------------------
  const raw = async (reply: FastifyReply, res: IncomingMessage) => {
    reply.status(res.statusCode ?? 502);
    if (isStream(res)) return reply.header("content-type", "text/event-stream; charset=utf-8").header("cache-control", "no-cache, no-transform").header("x-accel-buffering", "no").send(res);
    const text = await readBody(res, MAX_RESPONSE_BYTES);
    return text ? reply.header("content-type", "application/json; charset=utf-8").header("x-content-type-options", "nosniff").send(text) : reply.send();
  };
  for (const kind of ["channel", "session"] as const) {
    app.post<{ Params: { id: string } }>(`/${kind}s/:id/turns`, async (req, reply) => {
      const id = hashSchema.parse(req.params.id);
      const b = turnBody.parse(req.body);
      const { res } = await forwarder.turn(toWire(b.request), [{ id, auth: b.auth, state: b.state }], { allowFailover: false, kind, signal: abortOnClose(reply) });
      return raw(reply, res);
    });
    for (const action of kind === "channel" ? ["state", "close"] : ["cosign"])
      app.post<{ Params: { id: string } }>(`/${kind}s/:id/${action}`, async (req, reply) => {
        const work = await forwarder.owner(hashSchema.parse(req.params.id), kind);
        return raw(reply, await forwarder.send(work, action, JSON.stringify(jsonObject(req.body)), abortOnClose(reply)));
      });
  }
  return app;
}
