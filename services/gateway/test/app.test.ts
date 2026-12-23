import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abis, canonicalHash, toWire, ZERO_ADDRESS } from "@infer/protocol";
import type { FastifyInstance } from "fastify";
import { decodeFunctionData } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { heartbeatTypes } from "../src/app.js";
import { loadEnv } from "../src/env.js";
import { parseSse, type SseEvent } from "../src/sse.js";
import { anthropicToOpenAI } from "../src/translate.js";
import { b64, buyer, CHUNKS, COMPLETION, deployment, FakeChain, fakeMiner, id, INFER, minerA, minerB, MODEL, onChain, pay, sendJson, sendStream, signAuth, start } from "./helpers.js";
import { anthropicError, anthropicEvent, anthropicMessage, openAiChunk, openAiCompletion, openAiError, openAiModels } from "./shapes.js";

type Miner = Awaited<ReturnType<typeof fakeMiner>>;
let chain: FakeChain;
let app: FastifyInstance;
const miners: Miner[] = [];
const reply = (r: { body: any }, res: any) => (r.body.request?.stream ? sendStream(res) : sendJson(res, { ...COMPLETION, infer: INFER }));
const chat = { model: MODEL.modelId, max_tokens: 16, temperature: 0.7, messages: [{ role: "user", content: "a secret prompt" }] };
const events = async (body: string) => {
  const out: SseEvent[] = [];
  for await (const e of parseSse([Buffer.from(body)] as never)) out.push(e);
  return out;
};
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: "POST", url, payload: payload as object, headers });

beforeEach(async () => {
  chain = new FakeChain();
  const m = await fakeMiner(minerA.address, reply);
  miners.push(m);
  chain.list = [onChain(minerA.address, m.url)];
  chain.channel(1, minerA.address);
  app = await start(chain);
});
afterEach(async () => {
  await app.close();
  await Promise.all(miners.splice(0).map((m) => m.close()));
});

describe("completions", () => {
  it("forwards a paid OpenAI request and returns an OpenAI completion", async () => {
    const r = await post("/v1/chat/completions", chat, await pay(id(1), chat));
    expect(r.statusCode).toBe(200);
    openAiCompletion.parse(r.json());
    expect(r.json().infer).toEqual(INFER);
    expect(r.headers["x-infer-miner"]).toBe(minerA.address);
    const got = miners[0]!.received[0]!;
    expect(got.path).toBe(`/channels/${id(1)}/turns`);
    expect(got.body.request).toEqual({ ...chat, temperature: "0.7" });
    expect(Object.keys(got.body)).toEqual(["request", "auth"]);
  });

  it("streams OpenAI chunks, the infer event and [DONE]", async () => {
    const body = { ...chat, stream: true };
    const r = await post("/v1/chat/completions", body, await pay(id(1), body));
    expect(r.headers["content-type"]).toContain("text/event-stream");
    const ev = await events(r.body);
    expect(ev.at(-1)!.data).toBe("[DONE]");
    expect(ev).toHaveLength(CHUNKS.length + 2);
    for (const e of ev.slice(0, -1)) openAiChunk.parse(JSON.parse(e.data));
    expect(ev.at(-2)).toMatchObject({ event: "infer" });
    expect(JSON.parse(ev.at(-2)!.data)).toMatchObject({ ...INFER, choices: [] });
  });

  it("serves Anthropic messages when the signature covers the translated request", async () => {
    const body = { model: MODEL.modelId, max_tokens: 16, system: "Be brief", messages: [{ role: "user", content: "hi" }] };
    const headers = await pay(id(1), anthropicToOpenAI(body));
    const r = await post("/v1/messages", body, headers);
    expect(r.statusCode).toBe(200);
    expect(anthropicMessage.parse(r.json()).content).toEqual([{ type: "text", text: "Hello!" }]);
    expect(miners[0]!.received[0]!.body.request).toEqual(anthropicToOpenAI(body));
    const wrong = await post("/v1/messages", body, await pay(id(1), body));
    expect(wrong.statusCode).toBe(401);
    expect(anthropicError.parse(wrong.json()).error.type).toBe("authentication_error");
  });

  it("streams Anthropic events", async () => {
    const body = { model: MODEL.modelId, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };
    const r = await post("/v1/messages", body, await pay(id(1), anthropicToOpenAI(body)));
    const ev = await events(r.body);
    for (const e of ev) {
      const d = JSON.parse(e.data);
      expect(d.type).toBe(e.event);
      if (e.event !== "infer") anthropicEvent.parse(d);
    }
    expect(ev[0]!.event).toBe("message_start");
    expect(ev.slice(-3).map((e) => e.event)).toEqual(["message_delta", "infer", "message_stop"]);
  });

  it("reports a stream that ends early instead of ending it cleanly", async () => {
    const m = await fakeMiner(minerB.address, (_r, res) => sendStream(res, false));
    miners.push(m);
    chain.list.push(onChain(minerB.address, m.url));
    chain.channel(2, minerB.address);
    const body = { ...chat, stream: true };
    const a = await events((await post("/v1/chat/completions", body, await pay(id(2), body))).body);
    openAiError.parse(JSON.parse(a.at(-1)!.data));
    const msg = { model: MODEL.modelId, max_tokens: 1, stream: true, messages: [{ role: "user", content: "x" }] };
    const b = await events((await post("/v1/messages", msg, await pay(id(2), anthropicToOpenAI(msg)))).body);
    expect(b.at(-1)!.event).toBe("error");
  });

  it("keeps quiet streams open and passes on an error the miner reports mid-stream", async () => {
    const m = await fakeMiner(minerB.address, (_r, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(CHUNKS[0])}\n\n: working\n\ndata: {"error":{"code":"model_error","message":"Out of memory"}}\n\ndata: [DONE]\n\n`);
    });
    miners.push(m);
    chain.list.push(onChain(minerB.address, m.url));
    chain.channel(2, minerB.address);
    const msg = { model: MODEL.modelId, max_tokens: 1, stream: true, messages: [{ role: "user", content: "x" }] };
    const ev = await events((await post("/v1/messages", msg, await pay(id(2), anthropicToOpenAI(msg)))).body);
    expect(ev.map((e) => e.event)).toEqual(["message_start", "ping", "error"]);
    expect(anthropicError.parse(JSON.parse(ev[2]!.data)).error.message).toBe("Out of memory");
    const body = { ...chat, stream: true };
    const raw = (await post("/v1/chat/completions", body, await pay(id(2), body))).body;
    expect(raw).toContain(": waiting");
    expect(raw).toContain("model_error");
  });

  it("asks for payment, and passes a miner's 402 on with nextState", async () => {
    const none = await post("/v1/chat/completions", chat);
    expect(none.statusCode).toBe(402);
    expect(openAiError.parse(none.json()).error.code).toBe("payment_required");
    const m = await fakeMiner(minerB.address, (_r, res) => sendJson(res, { error: { code: "payment_required", message: "Sign the last state" }, infer: { nextState: INFER.nextState } }, 402));
    miners.push(m);
    chain.list.push(onChain(minerB.address, m.url));
    chain.channel(2, minerB.address);
    const r = await post("/v1/chat/completions", chat, await pay(id(2), chat));
    expect(r.statusCode).toBe(402);
    expect(r.json()).toMatchObject({ error: { code: "payment_required" }, infer: { nextState: INFER.nextState } });
  });

  it("rejects bad, expired and foreign signatures before the miner sees them", async () => {
    const h = await pay(id(1), chat);
    expect((await post("/v1/chat/completions", { ...chat, max_tokens: 99 }, h)).statusCode).toBe(401);
    chain.channel(2, minerA.address);
    expect((await post("/v1/chat/completions", chat, { ...h, "x-infer-channel": id(2) })).statusCode).toBe(401);
    const old = { "x-infer-channel": id(1), "x-infer-auth": b64(await signAuth(id(1), chat, -5)) };
    expect((await post("/v1/chat/completions", chat, old)).json().error.code).toBe("auth_expired");
    expect((await post("/v1/chat/completions", chat, { ...h, "x-infer-auth": "e30=" })).json().error.code).toBe("invalid_header");
    expect((await post("/v1/chat/completions", chat, { ...h, "x-infer-channel": id(9) })).statusCode).toBe(404);
    expect((await post("/v1/chat/completions", chat, { ...h, "x-infer-miner": minerB.address })).json().error.code).toBe("miner_mismatch");
    expect(miners[0]!.received).toHaveLength(0);
  });

  it("logs neither prompts nor signatures nor caller addresses", async () => {
    const lines: string[] = [];
    await app.close();
    app = await start(chain, {}, { logger: { write: (l) => void lines.push(l) } });
    const h = await pay(id(1), chat);
    await post("/v1/chat/completions?q=a+secret", chat, h);
    await post("/v1/chat/completions", { ...chat, max_tokens: 5 }, h);
    await app.inject({ method: "POST", url: "/v1/chat/completions", headers: { "content-type": "application/json" }, payload: '{"model": a secret prompt' });
    const log = lines.join("");
    expect(log).toContain('"route":"/v1/chat/completions"');
    for (const s of ["secret", h["x-infer-auth"], "127.0.0.1"]) expect(log).not.toContain(s);
  });

  it("counts tokens as a labelled estimate", async () => {
    const r = await post("/v1/messages/count_tokens", { model: "m", messages: [{ role: "user", content: "x".repeat(40) }] });
    expect(r.json()).toEqual({ input_tokens: 10, estimate: true, method: "utf8-bytes/4" });
  });
});

describe("failover", () => {
  async function setup(turnCount = 0) {
    chain.list.push(onChain(minerB.address, "http://127.0.0.1:1"));
    chain.channel(2, minerB.address);
    const state = { state: { channelId: id(2), nonce: "1", cumulativeAmount: "0", transcriptRoot: id(0), turnCount }, signature: "0x00" };
    return { "x-infer-channel": id(2), "x-infer-auth": b64(await signAuth(id(2), chat)), "x-infer-state": b64(state), "x-infer-failover": b64([{ channel: id(1), auth: await signAuth(id(1), chat) }]) };
  }
  it("uses a pre-signed alternate only when allowed", async () => {
    const h = await setup();
    const no = await post("/v1/chat/completions", chat, h);
    expect(no.statusCode).toBe(502);
    expect(no.json()).toMatchObject({ error: { code: "miner_unreachable" }, infer: { alternatives: [] } });
    const yes = await post("/v1/chat/completions", chat, { ...h, "x-infer-allow-failover": "1" });
    expect(yes.statusCode).toBe(200);
    expect(yes.headers["x-infer-channel"]).toBe(id(1));
  });
  it("stays with the miner once a turn has run", async () => {
    const r = await post("/v1/chat/completions", chat, { ...(await setup(3)), "x-infer-allow-failover": "1" });
    expect(r.statusCode).toBe(502);
    expect(r.json().infer.alternatives).toMatchObject([{ miner: minerA.address.toLowerCase() }]);
    expect(miners[0]!.received).toHaveLength(0);
  });
});

describe("catalogue and matching", () => {
  it("lists models in both shapes and keeps unknown weights apart", async () => {
    chain.list.push(onChain(minerB.address, "http://127.0.0.1:1", { models: [{ modelHash: id(0xdef), modelId: MODEL.modelId, priceInPerM: 1n, priceOutPerM: 1n }] }));
    const r = openAiModels.parse((await app.inject("/v1/models")).json());
    expect(r.data.map((m) => m.id)).toEqual([MODEL.modelId, `${MODEL.modelId}@00000000`]);
    const a = (await app.inject({ url: "/v1/models", headers: { "anthropic-version": "2023-06-01" } })).json();
    expect(a).toMatchObject({ has_more: false, first_id: MODEL.modelId, data: [{ type: "model", id: MODEL.modelId }, {}] });
    expect((await app.inject(`/v1/models/${MODEL.modelId}`)).json().infer).toMatchObject({ miners: 1, minPriceInPerM: "1000000", known: true, contextLength: 4096 });
    expect((await app.inject("/v1/models/none")).statusCode).toBe(404);
  });
  it("ranks by price, honours limits and labels demo miners", async () => {
    const m = await fakeMiner(minerB.address, reply, { demo: true, demoLabel: "Demo miner" });
    miners.push(m);
    chain.list.push(onChain(minerB.address, m.url, { models: [{ modelHash: MODEL.modelHash, modelId: "x", priceInPerM: 10_000n, priceOutPerM: 10_000n }] }));
    const r = (await post("/v1/match", { model: MODEL.modelId })).json();
    expect(r.miner).toMatchObject({ miner: minerB.address.toLowerCase(), demo: true, demoLabel: "Demo miner", estimatedCost: "20" });
    expect(r.candidates).toHaveLength(2);
    expect((await post("/v1/match", { model: MODEL.modelId, allowDemo: false })).json().miner.miner).toBe(minerA.address.toLowerCase());
    expect((await post("/v1/match", { model: MODEL.modelId, exclude: [minerB.address], maxPriceInPerM: "5" })).json().error.code).toBe("no_match");
    expect((await post("/v1/match", { model: "nope" })).statusCode).toBe(404);
  });
  it("does not match a miner whose endpoint answers for someone else", async () => {
    chain.list = [onChain(minerB.address, miners[0]!.url)];
    expect((await app.inject("/v1/miners")).json().items[0]).toMatchObject({ reachable: false, latencyMs: null });
    expect((await post("/v1/match", { model: MODEL.modelId })).json().error.code).toBe("no_match");
  });
  it("lists open requests the miner can serve", async () => {
    const base = { agent: buyer.address, modelHash: MODEL.modelHash, maxLatencyMs: 0, flops: 1n, confidential: false, fee: 5n, acceptDeadline: 9_999_999_999n, requestCommitment: id(7), block: 1n };
    chain.open = [{ ...base, sessionId: id(1), preferredMiner: ZERO_ADDRESS }, { ...base, sessionId: id(2), preferredMiner: minerB.address }, { ...base, sessionId: id(3), preferredMiner: ZERO_ADDRESS, modelHash: id(5) }, { ...base, sessionId: id(4), preferredMiner: ZERO_ADDRESS, confidential: true }];
    const r = (await app.inject(`/v1/requests/open?miner=${minerA.address}`)).json();
    expect(r.items.map((x: any) => x.sessionId)).toEqual([id(1)]);
    expect(r.items[0]).toMatchObject({ fee: "5", preferredMiner: null });
    expect((await app.inject("/v1/requests/open")).json().items).toHaveLength(4);
    expect((await app.inject("/v1/requests/open?miner=x")).statusCode).toBe(400);
  });
  it("accepts heartbeats signed by the miner, once", async () => {
    await app.inject("/v1/miners");
    const sentAt = Math.floor(Date.now() / 1000);
    const sign = (k: typeof minerA) => k.signTypedData({ domain: { name: "infer/gateway/v1", version: "1", chainId: 31337, verifyingContract: deployment.contracts.SpendVault }, types: heartbeatTypes, primaryType: "Heartbeat", message: { miner: minerA.address, load: 42n, sentAt: BigInt(sentAt) } });
    const hb = { miner: minerA.address, load: "42", sentAt, signature: await sign(minerA) };
    expect((await post("/v1/heartbeat", hb)).statusCode).toBe(204);
    expect((await app.inject("/v1/miners")).json().items[0]).toMatchObject({ load: "42", reportedLastSeen: sentAt });
    expect((await post("/v1/heartbeat", hb)).statusCode).toBe(409);
    expect((await post("/v1/heartbeat", { ...hb, signature: await sign(minerB) })).statusCode).toBe(401);
    expect((await post("/v1/heartbeat", { ...hb, sentAt: sentAt - 500 })).statusCode).toBe(400);
  });
});

describe("sessions", () => {
  it("returns calldata and a commitment", async () => {
    const r = (await post("/v1/sessions", { model: MODEL.modelId, request: chat, fee: "1000", agent: buyer.address, inputTokens: 10, outputTokens: 10 })).json();
    expect(r.requestCommitment).toBe(canonicalHash(toWire(chat)));
    expect(r.relay.offered).toBe(false);
    expect(r.calls.map((c: any) => c.to)).toEqual([deployment.contracts.InferenceToken, deployment.contracts.SessionEscrow]);
    const d = decodeFunctionData({ abi: abis.SessionEscrow, data: r.calls[1].data });
    expect(d.functionName).toBe("postRequest");
    expect(d.args![0]).toMatchObject({ fee: 1000n, maxLatencyMs: 60_000, flops: 40_000_000n, modelHash: MODEL.modelHash, requestCommitment: r.requestCommitment });
    const vault = (await post("/v1/sessions", { modelHash: MODEL.modelHash, requestCommitment: id(5), fee: "1", flops: "1", agent: buyer.address, viaVault: true })).json();
    expect(vault.calls.map((c: any) => c.to)).toEqual([deployment.contracts.SpendVault]);
  });
  it("validates input", async () => {
    expect((await post("/v1/sessions", { modelHash: MODEL.modelHash, fee: "1", flops: "1", agent: buyer.address })).statusCode).toBe(400);
    expect((await post("/v1/sessions", { modelHash: MODEL.modelHash, request: chat, requestCommitment: id(1), fee: "1", flops: "1", agent: buyer.address })).json().error.code).toBe("commitment_mismatch");
    expect((await post("/v1/sessions", { model: MODEL.modelId, request: chat, fee: "0", flops: "1", agent: buyer.address })).statusCode).toBe(400);
  });
});

describe("miner paths", () => {
  it("proxies turns, state, close and cosign to the owner only", async () => {
    const auth = await signAuth(id(1), chat);
    expect((await post(`/channels/${id(1)}/turns`, { request: chat, auth })).json()).toMatchObject({ infer: INFER });
    expect((await post(`/channels/${id(1)}/close`, { state: {}, signature: "0x" })).statusCode).toBe(200);
    chain.channel(3, minerA.address, { kind: "session" });
    await post(`/sessions/${id(3)}/cosign`, { result: {}, agentSig: "0x" });
    expect(miners[0]!.received.map((r) => r.path)).toEqual([`/channels/${id(1)}/turns`, `/channels/${id(1)}/close`, `/sessions/${id(3)}/cosign`]);
    expect((await post(`/sessions/${id(1)}/cosign`, {})).statusCode).toBe(404);
    expect((await post(`/channels/${id(1)}/admin`, {})).statusCode).toBe(404);
    expect((await post(`/channels/..%2f..%2finfo/state`, {})).statusCode).toBe(400);
  });
});

describe("keys and limits", () => {
  const register = async (channelId = id(1)) => {
    const request = { purpose: "gateway-key", channelId };
    return { request, auth: await signAuth(channelId, request) };
  };
  it("issues a key once per signature and stores only its hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-"));
    await app.close();
    app = await start(chain, { GATEWAY_STATE_DIR: dir });
    const body = await register();
    const r = await post("/v1/keys", body);
    expect(r.statusCode).toBe(201);
    const { key } = r.json();
    expect(readFileSync(join(dir, "keys.jsonl"), "utf8")).not.toContain(key);
    expect((await post("/v1/keys", body)).statusCode).toBe(409);
    expect((await post("/v1/keys", { ...body, request: { ...body.request, channelId: chain.channel(2, minerA.address) } })).statusCode).toBe(401);
    // The key survives a restart and stands in for x-infer-channel, but does not pay.
    await app.close();
    app = await start(chain, { GATEWAY_STATE_DIR: dir });
    const auth = b64(await signAuth(id(1), chat));
    expect((await post("/v1/chat/completions", chat, { authorization: `Bearer ${key}`, "x-infer-auth": auth })).statusCode).toBe(200);
    expect((await post("/v1/chat/completions", chat, { "x-api-key": key })).statusCode).toBe(402);
    expect((await post("/v1/chat/completions", chat, { authorization: "Bearer ik_wrong" })).statusCode).toBe(401);
  });
  it("limits per IP and per channel, and limits body size", async () => {
    await app.close();
    app = await start(chain, { RATE_LIMIT_PER_MIN: 3, MAX_BODY_BYTES: 2000 });
    const big = await post("/v1/chat/completions", { ...chat, messages: [{ role: "user", content: "x".repeat(3000) }] });
    expect(big.statusCode).toBe(413);
    await app.inject("/v1/models");
    await app.inject("/v1/models");
    const r = await app.inject("/v1/models");
    expect(r.statusCode).toBe(429);
    expect(openAiError.parse(r.json()).error.code).toBe("rate_limited");
    expect((await app.inject("/health")).json()).toEqual({ ok: true, service: "gateway", version: "0.1.0" });
    const inject = async (ip: string) => app.inject({ method: "POST", url: "/v1/chat/completions", payload: chat, headers: await pay(id(1), chat), remoteAddress: ip });
    for (const n of [1, 2, 3]) expect((await inject(`9.9.9.${n}`)).statusCode).toBe(200);
    const limited = await inject("9.9.9.4");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeTruthy();
  });
});

describe("environment", () => {
  const env = { CHAIN_ID: "31337", RPC_URL: "http://127.0.0.1:1", DEPLOYMENTS_JSON: JSON.stringify(deployment), PORT: "" };
  it("validates at boot without printing values", () => {
    expect(loadEnv(env).PORT).toBe(4001);
    expect(() => loadEnv({ ...env, CHAIN_ID: "1" })).toThrow(/Unsupported chain/);
    expect(() => loadEnv({ ...env, CHAIN_ID: "4663" })).toThrow(/is for chain 31337/);
    expect(() => loadEnv({ ...env, GATEWAY_SIGNER_KEY: "hunter2" })).toThrow(/^(?!.*hunter2).*GATEWAY_SIGNER_KEY/);
  });
});
