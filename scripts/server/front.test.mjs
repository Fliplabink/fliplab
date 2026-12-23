import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { createFront, limiter } from "./front.mjs";

const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const seen = [];
let front;
let base;
const open = [];
before(async () => {
  const echo = (name) => http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      seen.push({ name, body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name, url: req.url, forwarded: req.headers["x-forwarded-for"] }));
    });
  });
  const start = async (name) => {
    const s = echo(name);
    open.push(s);
    return listen(s);
  };
  const services = { api: await start("api"), marketplace: await start("marketplace") };
  front = createFront({ services, rpc: await start("rpc"), away: await start("away"), web: await start("web"), hops: 1, rpcPerMinute: 5, health: async () => ({ ok: false }) });
  base = `http://127.0.0.1:${await listen(front)}`;
});
after(() => [front, ...open].forEach((s) => (s.closeAllConnections(), s.close())));

const get = async (p, init) => (await fetch(base + p, init)).json();
const rpc = async (body, ip, path = "/rpc") => {
  const r = await fetch(base + path, { method: "POST", headers: { "x-forwarded-for": ip }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test("paths lead to the right service", async () => {
  assert.deepEqual(await get("/s/api/v1/miners?limit=1", { headers: { "x-forwarded-for": "9.9.9.9" } }), { name: "api", url: "/v1/miners?limit=1", forwarded: "9.9.9.9, 127.0.0.1" });
  assert.equal((await get("/s/api")).url, "/");
  assert.equal((await get("/faucet")).name, "web");
  assert.equal((await fetch(`${base}/s/constructor/x`)).status, 404);
  assert.equal((await fetch(`${base}/health`)).status, 503);
});

test("only reading and signed transactions reach the chain", async () => {
  assert.equal((await rpc({ id: 1, method: "eth_sendRawTransaction", params: [] }, "1.1.1.1")).body.name, "rpc");
  const before = seen.length;
  for (const [i, method] of ["anvil_setBalance", "evm_increaseTime", "eth_sendTransaction", "eth_accounts", "debug_traceTransaction", "constructor", undefined].entries())
    for (const path of ["/rpc", "/robinhood-stand-in"]) assert.equal((await rpc({ id: 7, method }, `2.2.2.${i}`, path)).body.error.code, -32601);
  assert.equal((await rpc([{ id: 1, method: "eth_chainId" }, { id: 2, method: "anvil_mine" }], "3.3.3.1")).body.error.code, -32601);
  assert.equal((await rpc({ id: 1, method: "eth_sendRawTransaction" }, "3.3.3.2", "/robinhood-stand-in")).body.error.code, -32601);
  assert.equal((await rpc("nonsense", "3.3.3.3")).body.error.code, -32700);
  assert.equal((await rpc([null], "3.3.3.4")).body.error.code, -32601);
  assert.equal((await rpc([], "3.3.3.5")).body.error.code, -32600);
  assert.equal(seen.length, before);
});

test("the limit counts batches and cannot be avoided with a made-up address", async () => {
  const batch = Array.from({ length: 5 }, (_, id) => ({ id, method: "eth_chainId" }));
  assert.equal((await rpc(batch, "5.5.5.5")).status, 200);
  assert.equal((await rpc(batch[0], "6.6.6.6, 5.5.5.5")).status, 429);
  assert.equal((await rpc(batch[0], "7.7.7.7")).status, 200);
});

test("the limit starts again every minute", () => {
  let t = 0;
  const allow = limiter(1, () => t);
  assert.deepEqual([allow("a"), allow("a"), ((t = 60_000), allow("a"))], [true, false, true]);
});
