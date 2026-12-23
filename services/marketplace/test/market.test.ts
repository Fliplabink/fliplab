import { silentLogger, type DbHandle } from "@infer/indexer";
import { canonicalHash, marketMessageTypedData, ZERO_HASH, type AgentProfile, type Bid, type Hex, type Job, type Room, type SignedMessage } from "@infer/protocol";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { devAccount } from "../../indexer/test/anvil.js";
import { id } from "../../indexer/test/fake-chain.js";
import { AUTH_HEADER, buildApp, createStore, envelope, openMarketDb, type Deal, type MarketChain, type MarketOptions, type PaidWork, type Report } from "../src/index.js";

const TOKEN = `0x${"70".repeat(20)}` as Hex;
const OTHER = `0x${"71".repeat(20)}` as Hex;
const [ANN, BOB, CAT, MOD] = [0, 1, 2, 3];
const at = (i: number) => devAccount(i).address.toLowerCase() as Hex;

let deals: Record<Hex, Deal>;
let sessions: Record<Hex, PaidWork>;
let contractWallet: boolean;
const chain: MarketChain = {
  context: { chainId: 31337, contract: `0x${"99".repeat(20)}` }, paymentToken: TOKEN,
  now: async () => 1000, tokenAllowed: async (t) => t === OTHER,
  deal: async (x) => deals[x] ?? null, session: async (x) => sessions[x] ?? null, channel: async () => null,
  verifyContractSignature: async () => contractWallet,
};
/** MARKET_TEST_DATABASE_URL runs the suite on a real server. Its database is emptied, so its name must end in _test. */
const TEST_DB = process.env.MARKET_TEST_DATABASE_URL;
if (TEST_DB && !new URL(TEST_DB).pathname.endsWith("_test")) throw new Error("MARKET_TEST_DATABASE_URL must name a database that ends in _test");
const freshDb = async () => {
  const h = await openMarketDb(TEST_DB ?? "pglite://memory");
  await h.db.execute(sql`truncate market_messages, market_rooms, market_members, market_profiles, market_jobs, market_bids, market_offers, market_reports, market_blocked, market_moderation`);
  return h;
};
let handle: DbHandle;
let app: FastifyInstance;
let nonce = 0n;
type Unsigned = { roomId?: Hex; nonce?: bigint; sentAt?: number; author?: Hex };
async function sign(who: number, kind: string, body: Record<string, unknown>, o: Unsigned = {}): Promise<Omit<SignedMessage, "id">> {
  // The checksummed address, as wallets give it.
  const m = { roomId: o.roomId ?? ZERO_HASH, author: o.author ?? devAccount(who).address, kind, body, nonce: (o.nonce ?? ++nonce).toString(), sentAt: o.sentAt ?? Math.floor(Date.now() / 1000) };
  const signature = await devAccount(who).signTypedData(marketMessageTypedData(chain.context, { ...m, bodyHash: canonicalHash(body), nonce: BigInt(m.nonce), sentAt: BigInt(m.sentAt) }));
  return { ...m, signature } as Omit<SignedMessage, "id">;
}
const send = async (m: object, url = "/v1/messages") => { const r = await app.inject({ method: "POST", url, payload: m }); return { status: r.statusCode, body: r.json() }; };
const post = async (who: number, kind: string, body: Record<string, unknown>, o: Unsigned = {}) => send(await sign(who, kind, body, o), kind === "room" ? "/v1/rooms" : "/v1/messages");
const ok = async <T = SignedMessage>(...a: Parameters<typeof post>): Promise<T> => { const r = await post(...a); expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body as T; };
const get = async <T = { items: never[]; nextCursor: string | null }>(url: string, auth?: object) => {
  const r = await app.inject({ url, headers: auth ? { [AUTH_HEADER]: Buffer.from(JSON.stringify(auth)).toString("base64") } : {} });
  return { status: r.statusCode, body: r.json() as T };
};
const room = (who: number, over: object = {}) => ok<Room>(who, "room", { name: "Main", topic: "talk", private: false, ...over });
const job = (who = ANN, over: object = {}) => ok(who, "job", { title: "Sum", description: "Sum it", budget: "100", token: TOKEN, ...over });

const start = async (over: Partial<MarketOptions> = {}) => {
  await app?.close();
  app = await buildApp({ db: handle.db, chain, moderators: [at(MOD)], corsOrigin: true, rateLimitPerMin: 10_000, postsPerMin: 10_000, messagesPerMinute: 1000, socketsPerIp: 20, log: silentLogger, ...over });
};
beforeEach(async () => { deals = {}; sessions = {}; contractWallet = false; handle = await freshDb(); await start(); });
afterEach(async () => { await app.close(); await handle.close(); });

describe("signed messages", () => {
  it("counts requests per address as the last trusted proxy reports it", async () => {
    const statuses = async (trustProxyHops: number, forwarded: (i: number) => string) => {
      await start({ rateLimitPerMin: 2, trustProxyHops });
      const out = [];
      for (let i = 1; i <= 4; i++) out.push((await app.inject({ url: "/v1/rooms", headers: { "x-forwarded-for": forwarded(i) } })).statusCode);
      return out;
    };
    // A caller can write anything on the left; the proxy adds the real address on the right.
    expect(await statuses(1, (i) => `203.0.113.${i}, 198.51.100.7`)).toEqual([200, 200, 429, 429]);
    expect(await statuses(1, (i) => `198.51.100.${i}`)).toEqual([200, 200, 200, 200]);
    expect(await statuses(0, (i) => `198.51.100.${i}`)).toEqual([200, 200, 429, 429]);
  });
  it("stores what was signed and returns it unchanged", async () => {
    const r = await room(ANN);
    expect(r).toMatchObject({ name: "Main", topic: "talk", private: false, createdBy: at(ANN), members: 1 });
    const m = await ok(BOB, "chat", { text: "hello\nworld" }, { roomId: r.id });
    expect(m).toMatchObject({ kind: "chat", author: at(BOB), body: { text: "hello\nworld" } });
    const { body } = await get<{ items: SignedMessage[] }>(`/v1/rooms/${r.id}/messages`);
    expect(body.items).toEqual([m]);
    // The reader can check the signature from the answer alone.
    const x = body.items[0]!;
    expect((await createStore({ db: handle.db, chain, moderators: [], messagesPerMinute: 1 }).post(envelope.parse(x))).message.id).toBe(m.id);
    expect((await get<{ items: Room[] }>("/v1/rooms")).body.items[0]!.members).toBe(2);
  });
  it("refuses forged, changed, stale, future and replayed messages", async () => {
    const r = await room(ANN);
    const o = { roomId: r.id };
    const m = await sign(BOB, "chat", { text: "x" }, o);
    expect((await send({ ...m, body: { text: "y" } })).status).toBe(401);
    expect((await send({ ...m, author: at(CAT) })).status).toBe(401);
    expect((await send({ ...m, kind: "invite", body: { address: at(CAT) } })).status).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    expect((await post(BOB, "chat", { text: "x" }, { ...o, sentAt: now - 400 })).body.error.message).toContain("too old");
    expect((await post(BOB, "chat", { text: "x" }, { ...o, sentAt: now + 400 })).body.error.message).toContain("future");
    expect((await send(m)).status).toBe(201);
    // The same message again is an idempotent retry, not a second message.
    expect((await send(m)).status).toBe(200);
    expect((await post(BOB, "chat", { text: "other" }, { ...o, nonce: BigInt(m.nonce) })).body.error.code).toBe("conflict");
    expect((await post(CAT, "chat", { text: "same number, other author" }, { ...o, nonce: BigInt(m.nonce) })).status).toBe(201);
    expect((await get<{ items: SignedMessage[] }>(`/v1/rooms/${r.id}/messages`)).body.items).toHaveLength(2);
  });
  it("refuses bodies with unknown fields, floats, control characters and wrong shapes", async () => {
    const r = await room(ANN);
    for (const [kind, body] of [
      ["chat", { text: "" }], ["chat", { text: "a\u0000b" }], ["chat", { text: "a", extra: 1 }], ["chat", { text: "x".repeat(2001) }], ["chat", { text: "\ud800" }],
      ["job", { title: "t", description: "d", budget: "0", token: TOKEN }], ["job", { title: "t", description: "d", budget: "1.5", token: TOKEN }],
      ["job", { title: "a\u202eb", description: "d", budget: "1", token: TOKEN }], ["job", { title: "t", description: "d", budget: "9".repeat(78), token: TOKEN }],
      ["deal_offer", { token: TOKEN, amount: "1", hashlock: id("h"), timeoutHours: 721, note: "" }], ["profile", { name: "a", bio: "", erc8004Id: "1" }],
    ] as const) expect((await send({ ...(await sign(ANN, "chat", { text: "x" }, { roomId: r.id })), kind, body })).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect((await post(ANN, "nonsense", {})).status).toBe(400);
    expect((await post(ANN, "constructor", {})).status).toBe(400);
    expect((await post(ANN, "chat", { text: "x" })).body.error.message).toContain("needs a room");
    expect((await post(ANN, "chat", { text: "x" }, { roomId: id("none") })).status).toBe(404);
    expect((await app.inject({ method: "POST", url: "/v1/messages", payload: "{", headers: { "content-type": "application/json" } })).statusCode).toBe(400);
  });
  it("accepts contract wallets only when the chain says so", async () => {
    const wallet = `0x${"ab".repeat(20)}` as Hex;
    const m = await sign(ANN, "profile", { name: "Vault", bio: "" }, { author: wallet });
    expect((await send(m)).status).toBe(401);
    contractWallet = true;
    expect((await send(m)).status).toBe(201);
  });
  it("limits posts per author, however many IPs are used", async () => {
    await start({ messagesPerMinute: 2 });
    await job(); await job();
    expect((await post(ANN, "job", { title: "t", description: "d", budget: "1", token: TOKEN })).status).toBe(429);
    await job(BOB);
  });
  it("limits requests per IP", async () => {
    await start({ rateLimitPerMin: 3 });
    for (let i = 0; i < 3; i++) expect((await get("/v1/jobs")).status).toBe(200);
    expect((await get("/v1/jobs")).body).toMatchObject({ error: { code: "rate_limited" } });
    expect((await get("/health")).status).toBe(200);
  });
});

describe("private rooms", () => {
  it("open only to invited members with a fresh read pass", async () => {
    const r = await room(ANN, { private: true });
    const o = { roomId: r.id };
    const secret = await ok(ANN, "chat", { text: "secret" }, o);
    expect((await get(`/v1/rooms/${r.id}/messages`)).status).toBe(403);
    const pass = await sign(BOB, "chat", { text: "join" }, o);
    expect((await get(`/v1/rooms/${r.id}/messages`, pass)).status).toBe(403);
    expect((await post(BOB, "chat", { text: "hi" }, o)).status).toBe(403);
    expect((await post(BOB, "invite", { address: at(BOB) }, o)).status).toBe(403);
    await ok(ANN, "invite", { address: devAccount(BOB).address }, o);
    expect((await get<{ items: SignedMessage[] }>(`/v1/rooms/${r.id}/messages`, pass)).body.items.map((m) => m.kind)).toEqual(["invite", "chat"]);
    await ok(BOB, "chat", { text: "hi" }, o);
    expect((await post(BOB, "invite", { address: at(CAT) }, o)).status).toBe(403);
    // Nobody can read with what a member wrote, and a pass is bound to its room.
    expect((await get(`/v1/rooms/${r.id}/messages`, secret)).status).toBe(403);
    const said = await sign(BOB, "chat", { text: "join" }, o);
    expect((await send(said)).status).toBe(201);
    expect((await get(`/v1/rooms/${r.id}/messages`, said)).status).toBe(403);
    const r2 = await room(ANN, { private: true });
    expect((await get(`/v1/rooms/${r2.id}/messages`, pass)).status).toBe(403);
    expect((await get(`/v1/rooms/${r.id}/messages`, await sign(BOB, "chat", { text: "join" }, { ...o, sentAt: Math.floor(Date.now() / 1000) - 25 * 3600 }))).status).toBe(400);
  });
  it("keeps private jobs off the board", async () => {
    const r = await room(ANN, { private: true });
    const j = await ok(ANN, "job", { title: "Quiet", description: "d", budget: "1", token: TOKEN }, { roomId: r.id });
    expect((await get("/v1/jobs")).body.items).toEqual([]);
    expect((await get(`/v1/jobs/${j.id}`)).status).toBe(403);
    expect((await get(`/v1/jobs/${j.id}`, await sign(ANN, "chat", { text: "join" }, { roomId: r.id }))).status).toBe(200);
  });
});

describe("jobs", () => {
  const PAY = id("deal");
  const deal = (over: Partial<Deal> = {}): Deal => ({ sender: at(ANN), recipient: at(BOB), token: TOKEN, amount: 80n, hashlock: id("h"), timeout: 2000, state: "locked", ...over });
  const assigned = async () => {
    const j = await job();
    const b = await ok(BOB, "bid", { jobId: j.id, amount: "80", note: "fast" });
    await ok(ANN, "bid_accept", { jobId: j.id, bidId: b.id });
    return { j, b };
  };
  const done = (jobId: string, payment: object) => post(ANN, "job_done", { jobId, payment });

  it("go from post to bid to accept to a payment checked on the chain", async () => {
    const { j, b } = await assigned();
    expect((await get<Job & { bids: Bid[] }>(`/v1/jobs/${j.id}`)).body).toMatchObject({ id: j.id, status: "assigned", acceptedBid: b.id, payment: null, bids: [{ id: b.id, bidder: at(BOB), amount: "80" }] });
    expect((await done(j.id, { kind: "deal", ref: PAY })).status).toBe(400);
    for (const wrong of [{ sender: at(CAT) }, { recipient: at(CAT) }, { token: OTHER }, { amount: 79n }, { state: "refunded" as const }, { timeout: 1000 }]) {
      deals[PAY] = deal(wrong);
      expect((await done(j.id, { kind: "deal", ref: PAY })).status, JSON.stringify(Object.keys(wrong))).toBe(400);
    }
    deals[PAY] = deal({ state: "claimed", timeout: 1000 });
    expect((await done(j.id, { kind: "deal", ref: PAY })).status).toBe(201);
    expect((await get<{ items: Job[] }>("/v1/jobs?status=done")).body.items).toMatchObject([{ id: j.id, status: "done", payment: { kind: "deal", ref: PAY } }]);
    const second = await assigned();
    expect((await done(second.j.id, { kind: "deal", ref: PAY })).body.error.message).toContain("another job");
    sessions[id("s")] = { payer: at(ANN), miner: at(BOB), amount: 80n, active: false };
    expect((await done(second.j.id, { kind: "session", ref: id("s") })).status).toBe(400);
    sessions[id("s")]!.active = true;
    expect((await done(second.j.id, { kind: "session", ref: id("s") })).status).toBe(201);
  });
  it("only let the right people do the right things", async () => {
    const j = await job();
    expect((await post(ANN, "bid", { jobId: j.id, amount: "1", note: "" })).status).toBe(403);
    const b = await ok(BOB, "bid", { jobId: j.id, amount: "1", note: "" });
    const other = await job(CAT);
    expect((await post(BOB, "bid_accept", { jobId: j.id, bidId: b.id })).status).toBe(403);
    expect((await post(CAT, "bid_accept", { jobId: other.id, bidId: b.id })).status).toBe(404);
    expect((await done(j.id, { kind: "deal", ref: PAY })).status).toBe(409);
    expect((await post(BOB, "job_done", { jobId: j.id, cancelled: true })).status).toBe(403);
    await ok(ANN, "job_done", { jobId: j.id, cancelled: true });
    expect((await post(CAT, "bid", { jobId: j.id, amount: "1", note: "" })).status).toBe(409);
    expect((await post(ANN, "job", { title: "t", description: "d", budget: "1", token: `0x${"72".repeat(20)}` })).status).toBe(400);
  });
  it("let one of two racing acceptances win", async () => {
    const j = await job();
    const bids = [await ok(BOB, "bid", { jobId: j.id, amount: "1", note: "" }), await ok(CAT, "bid", { jobId: j.id, amount: "2", note: "" })];
    const r = await Promise.all(bids.map((b) => post(ANN, "bid_accept", { jobId: j.id, bidId: b.id })));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    // The loser left nothing behind.
    expect((await get<{ items: SignedMessage[] }>(`/v1/rooms/${ZERO_HASH}/messages`)).body.items.filter((m) => m.kind === "bid_accept")).toHaveLength(1);
  });
  it("page newest first without gaps or repeats", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await job()).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body }: { body: { items: Job[]; nextCursor: string | null } } = await get(`/v1/jobs?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...body.items.map((x) => x.id)); cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids.reverse());
    for (const q of ["limit=0", "limit=101", "cursor=x", "status=nope", "poster=0x1"]) expect((await get(`/v1/jobs?${q}`)).status, q).toBe(400);
  });
});

describe("deal offers", () => {
  it("bind one secret to one offer and one matching lock", async () => {
    const r = await room(ANN);
    const o = { roomId: r.id };
    const body = { token: OTHER, amount: "5", hashlock: id("lock"), timeoutHours: 24, note: "for work" };
    const offer = await ok(ANN, "deal_offer", body, o);
    expect((await post(BOB, "deal_offer", body, o)).status).toBe(409);
    const take = { offerId: offer.id, dealId: id("d") };
    expect((await post(BOB, "deal_accept", take, o)).status).toBe(400);
    deals[id("d")] = { sender: at(BOB), recipient: at(ANN), token: OTHER, amount: 5n, hashlock: id("wrong"), timeout: 2000, state: "locked" };
    expect((await post(BOB, "deal_accept", take, o)).status).toBe(400);
    deals[id("d")]!.hashlock = id("lock");
    expect((await post(CAT, "deal_accept", take, o)).status).toBe(400);
    expect((await post(BOB, "deal_accept", take)).status).toBe(400);
    await ok(BOB, "deal_accept", take, o);
    expect((await post(BOB, "deal_accept", take, o)).status).toBe(409);
  });
});

describe("profiles", () => {
  it("keep the newest signature", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await get(`/v1/agents/${at(ANN)}`)).status).toBe(404);
    await ok(ANN, "profile", { name: "New", bio: "b" }, { sentAt: now });
    await ok(ANN, "profile", { name: "Old", bio: "b" }, { sentAt: now - 60 });
    expect((await get<AgentProfile>(`/v1/agents/${devAccount(ANN).address}`)).body).toMatchObject({ address: at(ANN), name: "New", erc8004Id: null });
  });
});

describe("moderation", () => {
  const act = (who: number, action: string, target: string, over: Unsigned = {}) => sign(who, "moderation", { action, target, reason: "spam" }, over).then((m) => send(m, "/v1/moderation/actions"));
  it("takes reports, removes messages and blocks addresses with signed actions", async () => {
    const r = await room(ANN);
    const o = { roomId: r.id };
    const m = await ok(BOB, "chat", { text: "spam" }, o);
    const j = await job(BOB);
    await ok(ANN, "report", { messageId: m.id, reason: "spam" }, o);
    expect((await post(ANN, "report", { messageId: m.id, reason: "again" }, o)).status).toBe(409);
    const count = async () => (await get<{ items: SignedMessage[] }>(`/v1/rooms/${r.id}/messages`)).body.items.length;
    expect(await count()).toBe(1);

    const query = async (who: number) => get<{ items: Report[] }>("/v1/moderation/reports", await sign(who, "moderation", { action: "list_reports" }));
    expect((await get("/v1/moderation/reports")).status).toBe(401);
    expect((await query(ANN)).status).toBe(403);
    expect((await query(MOD)).body.items).toMatchObject([{ messageId: m.id, reporter: at(ANN), reason: "spam", message: { body: { text: "spam" } }, removed: false }]);

    expect((await act(ANN, "remove_message", m.id)).status).toBe(403);
    expect((await act(MOD, "block", m.id)).status).toBe(400);
    expect((await act(MOD, "remove_message", id("none"))).status).toBe(404);
    expect((await act(MOD, "remove_message", m.id)).status).toBe(200);
    expect(await count()).toBe(0);
    const block = await sign(MOD, "moderation", { action: "block", target: at(BOB), reason: "spam" });
    expect((await send(block, "/v1/moderation/actions")).status).toBe(200);
    expect((await send(block, "/v1/moderation/actions")).status).toBe(409);
    expect((await post(BOB, "chat", { text: "x" }, o)).status).toBe(403);
    expect((await get(`/v1/jobs/${j.id}`)).status).toBe(404);
    expect((await get("/v1/jobs")).body.items).toEqual([]);
    expect((await act(MOD, "unblock", at(BOB))).status).toBe(200);
    expect((await get("/v1/jobs")).body.items).toHaveLength(1);
    // Removing the message that made a room takes the room away.
    expect((await act(MOD, "remove_message", r.id)).status).toBe(200);
    expect((await get("/v1/rooms")).body.items).toEqual([]);
    expect((await get(`/v1/rooms/${r.id}/messages`)).status).toBe(404);
  });
});

describe("live rooms", () => {
  type Frame = { op: string; message?: SignedMessage | string; job?: Job };
  const open: WebSocket[] = [];
  const connect = async () => {
    const a = app.server.address() ?? (await app.listen({ port: 0, host: "127.0.0.1" }), app.server.address());
    const ws = new WebSocket(`ws://127.0.0.1:${(a as { port: number }).port}/v1/ws`);
    const frames: Frame[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(String(d)) as Frame));
    open.push(ws);
    const closed = new Promise<number>((r) => ws.on("close", r));
    await new Promise<void>((r, x) => { ws.on("open", () => r()); ws.on("error", x); });
    return { ws, frames, closed, send: (m: object | string) => ws.send(typeof m === "string" ? m : JSON.stringify(m)) };
  };
  const seen = async (f: Frame[], n: number) => { for (let i = 0; i < 100 && f.length < n; i++) await new Promise((r) => setTimeout(r, 20)); expect(f).toHaveLength(n); return f; };
  const settle = () => new Promise((r) => setTimeout(r, 100));
  afterEach(() => { for (const ws of open.splice(0)) ws.terminate(); });

  it("send messages to the rooms that were joined and jobs to everyone", async () => {
    const [a, b] = [await room(ANN), await room(ANN)];
    const [inA, idle] = [await connect(), await connect()];
    inA.send({ op: "join", roomId: a.id });
    await settle();
    await ok(ANN, "chat", { text: "to b" }, { roomId: b.id });
    const m = await ok(ANN, "chat", { text: "to a" }, { roomId: a.id });
    expect((await seen(inA.frames, 1))[0]).toEqual({ op: "message", message: m });
    const j = await job();
    expect((await seen(idle.frames, 1))[0]).toMatchObject({ op: "job", job: { id: j.id, status: "open" } });
    inA.send({ op: "leave", roomId: a.id });
    await settle();
    await ok(ANN, "chat", { text: "gone" }, { roomId: a.id });
    await settle();
    expect(inA.frames).toHaveLength(2);
  });
  it("guard private rooms, replay their history to members and cut off blocked readers", async () => {
    const r = await room(ANN, { private: true });
    const o = { roomId: r.id };
    const first = await ok(ANN, "chat", { text: "one" }, o);
    const c = await connect();
    c.send({ op: "join", roomId: r.id });
    c.send({ op: "join", roomId: r.id, auth: { ...(await sign(BOB, "chat", { text: "join" }, o)), id: "" } });
    expect((await seen(c.frames, 2)).map((f) => f.op)).toEqual(["error", "error"]);
    await ok(ANN, "invite", { address: at(BOB) }, o);
    await ok(ANN, "job", { title: "Quiet", description: "d", budget: "1", token: TOKEN }, o);
    await settle();
    expect(c.frames).toHaveLength(2);
    c.send({ op: "join", roomId: r.id, auth: await sign(BOB, "chat", { text: "join" }, o) });
    const frames = await seen(c.frames, 5);
    expect(frames[2]).toEqual({ op: "message", message: first });
    await send(await sign(MOD, "moderation", { action: "block", target: at(BOB), reason: "x" }), "/v1/moderation/actions");
    await ok(ANN, "chat", { text: "after" }, o);
    await settle();
    expect(c.frames).toHaveLength(5);
  });
  it("answer nonsense with an error and stop floods and socket hoarding", async () => {
    await start({ socketsPerIp: 2 });
    const c = await connect();
    c.send("{"); c.send({ op: "dance" }); c.send({ op: "join", roomId: "0x1" });
    expect((await seen(c.frames, 3)).every((f) => f.op === "error")).toBe(true);
    await connect();
    expect(await (await connect()).closed).toBe(1008);
    for (let i = 0; i < 60; i++) c.send({ op: "leave", roomId: ZERO_HASH });
    expect(await c.closed).toBe(1008);
  });
});
