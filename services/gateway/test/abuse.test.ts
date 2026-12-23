import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { KEY_TTL_SECONDS, KeyStore, KeyStoreFull } from "../src/keys.js";
import { pinnedRequest, readBody } from "../src/ssrf.js";
import { FakeChain, fakeMiner, id, minerA, minerB, onChain, signAuth, start } from "./helpers.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

/** Sends headers at once and then one byte now and then, forever. */
async function dripping(): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const t = setInterval(() => res.write(" "), 200);
    res.on("close", () => clearInterval(t));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanup.push(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const withApp = (app: FastifyInstance) => (cleanup.push(() => app.close()), app);

describe("slow servers", () => {
  it("a miner that drips its /info does not hold up the catalogue", async () => {
    const good = await fakeMiner(minerA.address, () => {});
    cleanup.push(good.close);
    const chain = new FakeChain();
    chain.list = [onChain(minerA.address, good.url), onChain(minerB.address, await dripping())];
    const app = withApp(await start(chain));
    const t0 = Date.now();
    const r = await app.inject("/v1/models");
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(8000);
  }, 15_000);

  it("a slow read API does not hold up the catalogue", async () => {
    const good = await fakeMiner(minerA.address, () => {});
    cleanup.push(good.close);
    const chain = new FakeChain();
    chain.list = [onChain(minerA.address, good.url)];
    const app = withApp(await start(chain, { API_URL: await dripping() }));
    const t0 = Date.now();
    expect((await app.inject("/v1/models")).json().data).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(12_000);
  }, 15_000);

  it("a body has one limit in total, not one per chunk", async () => {
    const res = await pinnedRequest({ endpoint: await dripping(), path: "/x", method: "GET", policy: { local: true }, timeoutMs: 1000 });
    await expect(readBody(res, 1e6, 700)).rejects.toMatchObject({ code: "miner_timeout", sent: true });
  });
});

describe("key store", () => {
  const signer = minerA.address;
  const setup = (max?: number) => {
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    const clock = { t: 1_000_000 };
    let n = 0;
    const open = () => new KeyStore(dir, () => clock.t, max);
    const make = (s: KeyStore, channel: number, reg = `r${n++}`) => s.create({ channelId: id(channel), signer }, { id: reg, expiresAt: clock.t + 100 });
    return { file: join(dir, "keys.jsonl"), clock, open, make };
  };

  it("one channel cannot fill the store: its sixth key replaces its first", () => {
    const { open, make } = setup(6);
    const s = open();
    const other = make(s, 2)!.key;
    const own = Array.from({ length: 50 }, () => make(s, 1)!.key);
    expect(own.filter((k) => s.find(k))).toEqual(own.slice(-5));
    expect(s.find(other)?.channelId).toBe(id(2));
    expect(() => make(s, 3)).toThrow(KeyStoreFull);
    const again = open();
    expect(own.filter((k) => again.find(k))).toEqual(own.slice(-5));
  });

  it("appends one line per key and remembers used signatures across restarts", () => {
    const { file, clock, open, make } = setup();
    const s = open();
    const first = make(s, 1, "same")!;
    const before = readFileSync(file, "utf8");
    make(s, 2);
    expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
    for (let i = 0; i < 6; i++) make(s, 1);
    appendFileSync(file, '{"key":"cut o'); // a crash in the middle of a write
    const again = open();
    expect(make(again, 1, "same")).toBeNull();
    expect(make(open(), 1, "same")).toBeNull();
    expect(again.find(first.key)).toBeNull();
    clock.t += KEY_TTL_SECONDS + 1;
    open();
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("compacts a long journal while running", () => {
    const { file, clock, open, make } = setup();
    const s = open();
    for (let i = 0; i < 1500; i++) { clock.t += 10; make(s, 1); }
    expect(readFileSync(file, "utf8").split("\n").length).toBeLessThan(1100);
  });

  it("refuses a registration whose signature is valid for more than a day", async () => {
    const chain = new FakeChain();
    chain.channel(1, minerA.address);
    const app = withApp(await start(chain));
    const request = { purpose: "gateway-key", channelId: id(1) };
    const r = await app.inject({ method: "POST", url: "/v1/keys", payload: { request, auth: await signAuth(id(1), request, 90_000) } });
    expect([r.statusCode, r.json().error.code]).toEqual([400, "expiry_too_far"]);
  });
});
