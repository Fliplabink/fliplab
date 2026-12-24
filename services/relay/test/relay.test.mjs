/** The relay for miners without a public address. A miner of this test speaks its language; the real one is tested in miner/miner-node/tests/test_relay.py. */
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, parseAbi, recoverAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import WebSocket from "ws";
import { createFront } from "../../../scripts/server/front.mjs";
import { contractSignatures, createRelay, frame, KIND, loginMessage, unframe } from "../relay.mjs";

const abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const work = `0x${"ab".repeat(32)}`;
const until = async (f) => {
  for (let i = 0; i < 300; i++, await new Promise((r) => setTimeout(r, 10))) if (await f()) return;
  throw new Error("It did not happen in 3 s");
};
async function server(t, options = {}) {
  const relay = createRelay({ chainId: 4663, allowed: async () => true, ...options });
  const front = createFront({ services: {}, relay, health: async () => ({ ok: true }) });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  t.after(() => (relay.close(), front.closeAllConnections(), front.close()));
  const host = `127.0.0.1:${front.address().port}`;
  return { relay, host, base: `http://${host}` };
}
/** Logs in and calls `handle(head, body, reply)` for each request. */
async function miner(s, handle = () => {}, { account = privateKeyToAccount(generatePrivateKey()), change = {}, address = account.address.toLowerCase() } = {}) {
  const socket = new WebSocket(`ws://${s.host}/m/connect`);
  const seen = { address, account, socket, cancelled: [], requests: [], closed: false };
  socket.on("close", () => (seen.closed = true));
  const reply = await new Promise((resolve, reject) => {
    socket.on("error", reject);
    socket.on("message", async (data, binary) => {
      if (!binary) {
        const m = JSON.parse(data);
        if (m.type !== "hello") return resolve(m);
        const signature = await account.signMessage({ message: loginMessage({ host: s.host, chainId: 4663, miner: seen.address, nonce: m.nonce, ...change }) });
        return socket.send(JSON.stringify({ type: "login", miner: seen.address, signature }));
      }
      const f = unframe(data);
      if (f.kind === KIND.cancel) return seen.cancelled.push(f.id);
      const line = f.content.indexOf(10);
      const head = JSON.parse(f.content.subarray(0, line));
      seen.requests.push(head);
      handle(head, f.content.subarray(line + 1), (kind, content) => socket.send(frame(kind, f.id, typeof content === "object" && !Buffer.isBuffer(content) ? JSON.stringify(content) : content)));
    });
  });
  return Object.assign(seen, { reply });
}
const json = { status: 200, headers: { "content-type": "application/json" } };
const echo = (_head, body, reply) => (reply(KIND.head, json), reply(KIND.data, body), reply(KIND.end));

test("a request reaches the miner and the answer the customer, also in pieces while it is made", async (t) => {
  const s = await server(t);
  let more;
  const m = await miner(s, (head, body, reply) => {
    if (head.path.endsWith("/close")) return echo(head, body, reply);
    reply(KIND.head, { status: 200, headers: { "content-type": "text/event-stream", "set-cookie": "a=b", location: "https://example.com" } });
    reply(KIND.data, "data: one\n\n");
    more = () => (reply(KIND.data, "data: two\n\n"), reply(KIND.end));
  });
  assert.deepEqual([m.reply.type, s.relay.connected()], ["ready", [m.address]]);
  const big = "x".repeat(3_000_000).replace(/x$/, "€");
  const r = await fetch(`${s.base}/m/${m.account.address}/channels/${work}/close`, { method: "POST", body: big.slice(0, 900_000), headers: { "content-type": "application/json", authorization: "secret" } });
  assert.equal(await r.text(), big.slice(0, 900_000));
  assert.deepEqual(Object.keys(m.requests[0]).sort(), ["accept", "client", "method", "path", "type"]);
  const stream = await fetch(`${s.base}/m/${m.address}/channels/${work}/turns`, { method: "POST", body: "{}" });
  assert.deepEqual([stream.headers.get("set-cookie"), stream.headers.get("location"), stream.headers.get("x-content-type-options")], [null, null, "nosniff"]);
  const reader = stream.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: one\n\n");
  more();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: two\n\n");
  assert.equal((await reader.read()).done, true);
});

test("only the owner of a registered address can take its place", async (t) => {
  let registered = true;
  const s = await server(t, { allowed: async () => { if (registered === null) throw new Error("no chain"); return registered; }, recheckMs: 50 });
  for (const change of [{ host: "other.example" }, { chainId: 1 }, { nonce: "00" }]) assert.match((await miner(s, echo, { change })).reply.reason, /signature/);
  registered = null;
  assert.match((await miner(s)).reply.reason, /cannot be read/);
  registered = false;
  assert.match((await miner(s)).reply.reason, /not registered/);
  assert.deepEqual(s.relay.connected(), []);
  registered = true;
  const m = await miner(s, echo);
  registered = null; // the chain does not answer: the miner stays
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(m.closed, false);
  registered = false;
  await until(() => m.closed);
  assert.equal((await fetch(`${s.base}/m/${m.address}/health`)).status, 503);
});

test("a miner that is a contract logs in with its mining key, until the key is replaced", async (t) => {
  const address = `0x${"c0".repeat(20)}`;
  const [key, stranger] = [0, 1].map(() => privateKeyToAccount(generatePrivateKey()));
  let mining = key.address;
  // The answers of a chain on which the contract is.
  const client = createPublicClient({ transport: custom({ request: async ({ method, params }) => {
    if (mining === null) throw new Error("no chain");
    if (method === "eth_chainId") return "0x1237";
    assert.equal(params[0].to, address);
    const { args: [hash, signature] } = decodeFunctionData({ abi, data: params[0].data });
    return encodeFunctionResult({ abi, result: (await recoverAddress({ hash, signature })) === mining ? "0x1626ba7e" : "0xffffffff" });
  } }, { retryCount: 0 }) });
  const s = await server(t, { contractSigned: contractSignatures(client), recheckMs: 50 });
  assert.match((await miner(s, echo, { account: stranger, address })).reply.reason, /signature/);
  assert.match((await miner(s, echo, { account: key, address, change: { host: "other.example" } })).reply.reason, /signature/);
  const m = await miner(s, echo, { account: key, address });
  assert.deepEqual([m.reply.type, s.relay.connected()], ["ready", [address]]);
  mining = null; // the chain does not answer: the miner stays, and nobody new comes in
  assert.match((await miner(s, echo, { account: key, address })).reply.reason, /cannot be read/);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(m.closed, false);
  mining = stranger.address;
  await until(() => m.closed);
  assert.match((await miner(s, echo, { account: key, address })).reply.reason, /signature/);
  assert.equal((await miner(s, echo, { account: stranger, address })).reply.type, "ready");
});

test("a server that cannot ask contracts takes keys only", async (t) => {
  assert.match((await miner(await server(t), echo, { address: `0x${"c0".repeat(20)}` })).reply.reason, /signature/);
});

test("only the public routes of a miner exist", async (t) => {
  const s = await server(t);
  const m = await miner(s, echo);
  const ask = async (path, method = "GET") => (await fetch(`${s.base}/m/${path}`, { method })).status;
  assert.deepEqual(
    await Promise.all([ask(`${m.address}/info`), ask(`${m.address}/info?x=1`), ask(`${m.address}/docs`), ask(`${m.address}/channels/0x12/turns`, "POST"), ask(`${m.address}/info`, "POST"), ask(`${m.address}/channels/${work}/turns`), ask("connect"), ask(`0x${"1".repeat(40)}/info`)]),
    [200, 404, 404, 404, 405, 405, 404, 503],
  );
  assert.equal(m.requests.length, 1);
});

test("a miner cannot show pages or redirects under the server's name, and cannot break it", async (t) => {
  const s = await server(t, { silentMs: 300 });
  const answers = [
    (r) => r(KIND.head, { status: 200, headers: { "content-type": "text/html" } }),
    (r) => r(KIND.head, { status: 302, headers: { "content-type": "application/json" } }),
    (r) => r(KIND.head, { status: 9999, headers: {} }), (r) => r(KIND.head, "null"), (r) => r(KIND.head, "{"), (r) => r(KIND.data, "early"), (r) => r(KIND.end), (r) => r(KIND.fail), (r) => r(99),
  ];
  const m = await miner(s, (_h, _b, reply) => answers.shift()(reply));
  for (let n = answers.length; n > 0; n--) assert.equal((await fetch(`${s.base}/m/${m.address}/info`)).status, 502, `${n} left`);
  m.socket.send(frame(KIND.data, 12345, "nobody asked"));
  m.socket.send(Buffer.from([1]));
  answers.push((r) => (r(KIND.head, { status: 204, headers: {} }), r(KIND.end)));
  assert.equal((await fetch(`${s.base}/m/${m.address}/info`)).status, 204);
});

test("limits: size, requests at once, requests a minute, answers nobody collects", async (t) => {
  const s = await server(t, { maxBody: 1000, perMiner: 2, perMinute: 7, maxUnread: 100_000 });
  const m = await miner(s, () => {});
  const url = `${s.base}/m/${m.address}`;
  assert.equal((await fetch(`${url}/channels/${work}/turns`, { method: "POST", body: "x".repeat(1001) })).status, 413);
  const leave = new AbortController();
  const waiting = [1, 2].map(() => fetch(`${url}/info`, { signal: leave.signal }).catch(() => "left"));
  await until(() => m.requests.length === 2);
  assert.equal((await fetch(`${url}/info`)).status, 503);
  leave.abort();
  assert.deepEqual(await Promise.all(waiting), ["left", "left"]);
  await until(() => m.cancelled.length === 2);
  const lazy = await miner(s, (_h, _b, reply) => {
    reply(KIND.head, json);
    for (let i = 0; i < 100; i++) reply(KIND.data, Buffer.alloc(200_000));
  });
  await new Promise((resolve) => http.get(`${s.base}/m/${lazy.address}/info`, (r) => (r.pause(), r.on("error", () => {}), resolve())));
  await until(() => lazy.cancelled.length > 0);
  for (let i = 0; i < 2; i++) await fetch(`${s.base}/m/0x${"1".repeat(40)}/info`);
  assert.equal((await fetch(`${s.base}/m/0x${"1".repeat(40)}/info`)).status, 429);
});

test("a new connection of the same miner takes over, the old one finishes its work", async (t) => {
  const s = await server(t);
  let finish;
  const old = await miner(s, (_h, _b, reply) => (finish = () => (reply(KIND.head, json), reply(KIND.data, '"old"'), reply(KIND.end))));
  const first = fetch(`${s.base}/m/${old.address}/info`);
  await until(() => finish);
  const next = await miner(s, (_h, _b, reply) => (reply(KIND.head, json), reply(KIND.data, '"new"'), reply(KIND.end)), { account: old.account });
  assert.equal(await (await fetch(`${s.base}/m/${old.address}/info`)).json(), "new");
  assert.equal(old.closed, false);
  finish();
  assert.equal(await (await first).json(), "old");
  await until(() => old.closed);
  const pending = miner(s, () => {}, { account: old.account }).then(async (m) => {
    const r = fetch(`${s.base}/m/${old.address}/info`);
    await until(() => m.requests.length);
    m.socket.terminate();
    return (await r).status;
  });
  assert.equal(await pending, 502);
  assert.deepEqual(s.relay.connected(), []);
  assert.ok(next);
});
