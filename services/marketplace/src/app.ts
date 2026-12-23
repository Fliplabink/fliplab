import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { createLogger, errText, type Database, type Logger } from "@infer/indexer";
import type { Hex } from "@infer/protocol";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { BaseError } from "viem";
import { z } from "zod";
import { address, envelope, hash, type Envelope } from "./bodies.js";
import type { MarketChain } from "./chain.js";
import { bad, MarketError } from "./errors.js";
import { createHub, MAX_ROOMS } from "./hub.js";
import { createStore, type Posted } from "./store.js";

export const VERSION = "0.1.0";
/** Header with a signed read pass (or a signed moderator query), base64 or base64url JSON. */
export const AUTH_HEADER = "x-infer-auth";
const REPLAY = 100;

export type MarketOptions = {
  db: Database; chain: MarketChain; moderators: readonly Hex[]; corsOrigin: true | string[]; rateLimitPerMin: number; postsPerMin: number;
  messagesPerMinute: number; socketsPerIp: number; trustProxyHops?: number; log?: Logger; now?: () => number;
};

const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().regex(/^\d{1,15}$/, "is not a cursor").transform(Number).optional(),
});
const jobQuery = page.extend({ status: z.enum(["open", "assigned", "done", "cancelled"]).optional(), poster: address.optional() });
const wsMessage = z.discriminatedUnion("op", [
  z.object({ op: z.literal("join"), roomId: hash, auth: envelope.nullish() }),
  z.object({ op: z.literal("leave"), roomId: hash }),
]);

export async function buildApp(o: MarketOptions): Promise<FastifyInstance> {
  const log = o.log ?? createLogger("marketplace");
  const store = createStore({ db: o.db, chain: o.chain, moderators: o.moderators, messagesPerMinute: o.messagesPerMinute, ...(o.now ? { now: o.now } : {}) });
  const hub = createHub(o.socketsPerIp);
  // Request logging stays off: addresses and IPs in access logs would link people to wallets.
  const hops = o.trustProxyHops ?? 0;
  const app = Fastify({ logger: false, trustProxy: hops ? (_address: string, hop: number) => hop < hops : false, bodyLimit: 32 * 1024 });
  await app.register(cors, { origin: o.corsOrigin, methods: ["GET", "HEAD", "POST"], allowedHeaders: ["content-type", AUTH_HEADER], maxAge: 3600 });
  await app.register(rateLimit, {
    max: o.rateLimitPerMin, timeWindow: 60_000, allowList: (req) => req.url === "/health",
    errorResponseBuilder: () => new MarketError(429, "rate_limited", "Too many requests, try again in a minute"),
  });
  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

  const describe = (e: unknown): { status: number; code: string; message: string } => {
    if (e instanceof MarketError) return e;
    if (e instanceof BaseError) {
      log.warn("chain read failed", { error: errText(e) });
      return { status: 502, code: "chain_unavailable", message: "The chain could not be read right now" };
    }
    const status = (e as { statusCode?: number }).statusCode;
    if (status && status < 500) return { status, code: "bad_request", message: (e as Error).message };
    // Two messages with the same unique value can race past the checks. The database keeps one of them.
    if (/23505|duplicate key/.test(`${(e as { code?: string }).code ?? ""} ${String((e as Error).cause ?? e)}`)) return { status: 409, code: "conflict", message: "Someone else was faster, load the page again" };
    log.error("request failed", { error: errText((e as Error).cause ?? e) });
    return { status: 500, code: "internal", message: "Internal error" };
  };
  app.setErrorHandler((e, _req, reply) => {
    const { status, code, message } = describe(e);
    return reply.code(status).send({ error: { code, message } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "not_found", message: "No such route" } }));

  const parse = <S extends z.ZodType>(schema: S, value: unknown): z.output<S> => {
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    const i = r.error.issues[0]!;
    throw new MarketError(400, "invalid_parameter", `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`);
  };
  const passOf = (req: FastifyRequest): Envelope | null => {
    const h = req.headers[AUTH_HEADER];
    if (typeof h !== "string") return null;
    let json: unknown;
    try { json = JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { throw bad(`${AUTH_HEADER} must be base64 JSON`); }
    return parse(envelope, json);
  };
  const idOf = (req: FastifyRequest) => parse(z.object({ id: hash }), req.params).id;
  const publish = (p: Posted) => {
    if (!p.created) return;
    if (p.message.kind !== "report") hub.message(p.message);
    if (p.job) hub.job(p.job, p.isPrivate);
  };
  const limited = { config: { rateLimit: { max: o.postsPerMin, timeWindow: 60_000 } } };

  app.get("/health", async () => ({ ok: true, service: "marketplace", version: VERSION }));
  app.get("/v1/rooms", async (req) => { const q = parse(page, req.query); return store.rooms(q.limit, q.cursor ?? null); });
  app.post("/v1/rooms", limited, async (req, reply) => {
    const e = parse(envelope, req.body);
    if (e.kind !== "room") throw bad("Only a room message creates a room");
    const p = await store.post(e);
    publish(p);
    return reply.code(p.created ? 201 : 200).send(await store.room(p.message.id as Hex));
  });
  app.get("/v1/rooms/:id/messages", async (req, reply) => {
    const id = idOf(req);
    const q = parse(page, req.query);
    if ((await store.openRoom(id, passOf(req))).private) reply.header("cache-control", "private, no-store");
    return store.messages(id, q.limit, q.cursor ?? null);
  });
  app.post("/v1/messages", limited, async (req, reply) => {
    const p = await store.post(parse(envelope, req.body));
    publish(p);
    return reply.code(p.created ? 201 : 200).send(p.message);
  });
  app.get("/v1/jobs", async (req) => { const q = parse(jobQuery, req.query); return store.jobs({ ...q, cursor: q.cursor ?? null }); });
  app.get("/v1/jobs/:id", async (req) => store.job(idOf(req), passOf(req)));
  app.get("/v1/agents/:address", async (req) => store.profile(parse(z.object({ address }), req.params).address));
  app.post("/v1/moderation/actions", limited, async (req) => {
    const r = await store.moderate(parse(envelope, req.body));
    if (r.blocked) hub.evict(r.blocked);
    return { id: r.id };
  });
  app.get("/v1/moderation/reports", async (req) => {
    const pass = passOf(req);
    if (!pass) throw new MarketError(401, "unauthorized", `Send a signed moderation message in ${AUTH_HEADER}`);
    const q = parse(page, req.query);
    return store.reports(pass, q.limit, q.cursor ?? null);
  });

  app.get("/v1/ws", { websocket: true }, (ws, req) => {
    if (!hub.add(ws, req.ip)) { ws.close(1008, "Too many connections"); return; }
    let budget = 60;
    let windowStart = Date.now();
    const handle = async (raw: string) => {
      let json: unknown;
      try { json = JSON.parse(raw); } catch { throw bad("Messages must be JSON"); }
      const m = parse(wsMessage, json);
      if (m.op === "leave") { hub.leave(ws, m.roomId); return; }
      const room = await store.openRoom(m.roomId, m.auth ?? null);
      if (!hub.join(ws, m.roomId, room.who)) throw bad(`A connection can join at most ${MAX_ROOMS} rooms`);
      // The pass opens the live feed, so the history of a private room comes with it, oldest first.
      if (room.private) for (const x of (await store.messages(m.roomId, REPLAY, null)).items.reverse()) hub.send(ws, { op: "message", message: x });
    };
    // One at a time, so that a leave cannot overtake the join before it.
    let queue = Promise.resolve();
    ws.on("message", (data) => {
      if (Date.now() - windowStart > 60_000) { budget = 60; windowStart = Date.now(); }
      if (--budget < 0) { ws.close(1008, "Too many messages"); return; }
      queue = queue.then(() => handle(String(data))).catch((e: unknown) => hub.send(ws, { op: "error", message: describe(e).message }));
    });
  });
  app.addHook("preClose", async () => hub.close());
  return app;
}
