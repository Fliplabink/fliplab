/**
 * Lets miners without a public address take customers. The miner calls this server and keeps that one connection open. What customers
 * send to /m/<miner's address>/… goes down that connection, and the answer comes back the same way. The other half is
 * miner/miner-node/src/infer_miner/relay.py. How it works: README.md, "Miners without a public address".
 *
 * This server can read what passes through it. It cannot change it unnoticed: requests are signed by the buyer, results by the miner.
 */
import { randomBytes } from "node:crypto";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, hashMessage, parseAbi, recoverMessageAddress } from "viem";
import { WebSocketServer } from "ws";
import { limiter } from "../../scripts/server/front.mjs";

const ROUTES = { GET: /^\/(health|info)$/, POST: /^\/(channels\/0x[0-9a-f]{64}\/(turns|state|close)|sessions\/0x[0-9a-f]{64}\/(turns|cosign)|tasks)$/i };
/** Kinds of frames: one byte, then the number of the request in four, then the content. */
export const KIND = { request: 1, cancel: 2, head: 3, data: 4, end: 5, fail: 6 };
const TYPES = /^(application\/json|text\/event-stream)(;.*)?$/i;
const KEPT = ["content-type", "cache-control", "retry-after", "x-accel-buffering"];
const MB = 1024 * 1024;
export const defaults = {
  maxBody: 8 * MB, // as the miner's MAX_BODY_BYTES
  maxHeld: 64 * MB, // request bodies of all customers that are still arriving
  maxUnread: 4 * MB, // of one answer that the customer does not collect
  perMiner: 128, // requests at once
  perClient: 128, // requests at once. The gateway is one client and carries many customers
  perMinute: 1200, // requests of one client
  maxMiners: 500,
  bodyMs: 60_000,
  silentMs: 120_000, // the miner sends a sign of life every 10 seconds while it works
  loginMs: 10_000,
  pingMs: 20_000,
  recheckMs: 600_000,
};

export const loginMessage = ({ host, chainId, miner, nonce }) => `Relay login\nserver: ${host}\nchain: ${chainId}\nminer: ${miner}\nnonce: ${nonce}`;
export function frame(kind, id, content = "") {
  const head = Buffer.alloc(5);
  head.writeUInt8(kind, 0);
  head.writeUInt32BE(id, 1);
  return Buffer.concat([head, Buffer.from(content)]);
}
export const unframe = (b) => (b.length < 5 ? null : { kind: b.readUInt8(0), id: b.readUInt32BE(1), content: b.subarray(5) });

const erc1271 = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
/** Asks the contract at `address` whether it signed. Throws when the chain cannot be read. `client` is a public client of viem. */
export const contractSignatures = (client) => async (address, { message, signature }) => {
  if (!/^0x[0-9a-f]{130}$/i.test(String(signature))) return false;
  try {
    return (await client.readContract({ address, abi: erc1271, functionName: "isValidSignature", args: [hashMessage(message), signature] })) === "0x1626ba7e";
  } catch (e) {
    if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError)) return false;
    throw e;
  }
};

/**
 * `allowed(address)` says whether this address may take customers now, `contractSigned(address, { message, signature })` whether
 * the contract at an address accepts a signature. Both throw when that cannot be found out. Without the second only keys can log in.
 */
export function createRelay({ chainId, allowed, contractSigned, say = () => {}, ...options }) {
  const o = { ...defaults, ...options };
  const miners = new Map(); // address -> the connection that gets new requests
  const all = new Set(); // every connection, also those that have not logged in
  const inFlight = new Map(); // client -> requests at once
  const often = limiter(o.perMinute);
  const logins = limiter(30);
  let held = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MB, perMessageDeflate: false });

  const answer = (res, status, code, message, headers = {}) => {
    if (res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
    res.end(JSON.stringify({ error: { code, message } }));
  };

  async function read(req) {
    let size = 0;
    const parts = [];
    const timer = setTimeout(() => req.destroy(), o.bodyMs);
    try {
      for await (const part of req) {
        size += part.length;
        held += part.length;
        if (size > o.maxBody) return { status: 413, code: "body_too_large", message: `The body may have at most ${o.maxBody} bytes` };
        if (held > o.maxHeld) return { status: 503, code: "busy", message: "Too much is arriving at once. Try again shortly" };
        parts.push(part);
      }
      return { body: Buffer.concat(parts) };
    } finally {
      clearTimeout(timer);
      held -= size;
    }
  }

  /** One customer's request: /m/<address>/<route of the miner>. */
  async function request(req, res, client) {
    const [, address, path] = /^\/m\/(0x[0-9a-f]{40})(\/.*)$/i.exec(req.url) ?? [];
    if (!path || !Object.values(ROUTES).some((r) => r.test(path))) return answer(res, 404, "not_found", "Nothing here");
    if (!ROUTES[req.method]?.test(path)) return answer(res, 405, "method_not_allowed", "This method is not offered here");
    const now = inFlight.get(client) ?? 0;
    if (!often(client) || now >= o.perClient) return answer(res, 429, "rate_limited", "Too many requests. Wait a minute", { "retry-after": "60" });
    inFlight.set(client, now + 1);
    res.once("close", () => {
      const left = inFlight.get(client) - 1;
      if (left) inFlight.set(client, left);
      else inFlight.delete(client);
    });
    const miner = address.toLowerCase();
    const away = () => answer(res, 503, "miner_offline", "This miner is not connected at the moment", { "retry-after": "30" });
    if (!miners.has(miner)) return away();
    const got = await read(req);
    if (!got.body) return answer(res, got.status, got.code, got.message, { connection: "close" });
    const link = miners.get(miner); // it may have changed while the body arrived
    if (!link) return away();
    if (link.requests.size >= o.perMiner) return answer(res, 503, "busy", "This miner has too many requests at once. Try again shortly", { "retry-after": "5" });
    if (res.destroyed) return;

    const id = (link.next = (link.next % 0xffffffff) + 1);
    const lost = (message) => {
      if (!link.requests.delete(id)) return;
      clearTimeout(entry.timer);
      answer(res, 502, "miner_unreachable", message);
    };
    const entry = { res, lost, timer: null };
    entry.touch = () => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        link.socket.send(frame(KIND.cancel, id));
        lost("The miner did not answer in time");
      }, o.silentMs);
    };
    link.requests.set(id, entry);
    entry.touch();
    res.on("close", () => {
      clearTimeout(entry.timer);
      if (link.requests.delete(id)) link.socket.send(frame(KIND.cancel, id));
    });
    const head = { method: req.method, path, client, type: req.headers["content-type"], accept: req.headers.accept };
    link.socket.send(frame(KIND.request, id, Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), got.body])));
  }

  /** One frame from a miner. Whatever it sends, it reaches only the customers who asked this miner. */
  function receive(link, data) {
    const f = unframe(data);
    const entry = f && link.requests.get(f.id);
    if (!entry) return;
    entry.touch();
    const { res } = entry;
    const refuse = (message) => {
      link.socket.send(frame(KIND.cancel, f.id));
      entry.lost(message);
    };
    if (f.kind === KIND.head) {
      let head;
      try {
        head = JSON.parse(f.content);
      } catch {
        return refuse("The miner's answer cannot be read");
      }
      const headers = Object.fromEntries(KEPT.filter((k) => typeof head?.headers?.[k] === "string" && /^[\x20-\x7e]{1,200}$/.test(head.headers[k])).map((k) => [k, head.headers[k]]));
      const empty = head?.status === 204;
      // No web pages and no redirects: they would appear under this server's name.
      if (res.headersSent || !Number.isInteger(head?.status) || head.status < 200 || head.status > 599 || (head.status >= 300 && head.status < 400) || (!empty && !TYPES.test(headers["content-type"] ?? ""))) return refuse("The miner's answer is not allowed");
      res.writeHead(head.status, { ...headers, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
      res.flushHeaders();
    } else if (f.kind === KIND.data) {
      if (!res.headersSent) return refuse("The miner's answer cannot be read");
      res.write(f.content);
      if (res.writableLength > o.maxUnread) refuse("The answer was not collected");
    } else if (f.kind === KIND.end) {
      if (!res.headersSent) return entry.lost("The miner's answer is empty");
      link.requests.delete(f.id);
      clearTimeout(entry.timer);
      res.end();
    } else if (f.kind === KIND.fail) entry.lost("The miner could not answer");
    if (link.replaced && !link.requests.size) link.socket.close(1000);
  }

  async function check(address) {
    try {
      return (await allowed(address)) ? null : "This address is not registered as a miner";
    } catch {
      return "The registration cannot be read at the moment";
    }
  }

  function connected(socket, host) {
    const link = { socket, requests: new Map(), next: 0, miner: null, alive: true, replaced: false };
    all.add(link);
    const nonce = randomBytes(32).toString("hex");
    const timer = setTimeout(() => socket.terminate(), o.loginMs);
    const refuse = (reason) => {
      socket.send(JSON.stringify({ type: "refused", reason }));
      socket.close(1008);
    };
    socket.on("error", () => socket.terminate());
    socket.on("pong", () => (link.alive = true));
    socket.on("close", () => {
      clearTimeout(timer);
      all.delete(link);
      if (miners.get(link.miner) === link) {
        miners.delete(link.miner);
        say(`Miner ${link.miner} is gone`);
      }
      for (const r of [...link.requests.values()]) r.lost("The connection to the miner was lost");
    });
    let begun = false;
    socket.on("message", async (data, binary) => {
      if (link.miner) return binary ? receive(link, data) : undefined;
      if (begun) return socket.terminate(); // one attempt for each connection
      begun = true;
      let login;
      try {
        login = JSON.parse(data);
      } catch {
        return refuse("The login cannot be read");
      }
      const miner = String(login?.miner).toLowerCase();
      const proof = { message: loginMessage({ host, chainId, miner, nonce }), signature: login?.signature };
      const signer = await recoverMessageAddress(proof).catch(() => null);
      const contract = signer?.toLowerCase() !== miner;
      const wrong = "The signature does not belong to this address";
      if (contract && (!signer || !contractSigned)) return refuse(wrong);
      const reason = await check(miner);
      if (reason) return refuse(reason);
      if (contract) {
        // Its stake belongs to another wallet: then the miner is a contract, which knows its mining key.
        const signed = await contractSigned(miner, proof).catch(() => null);
        if (!signed) return refuse(signed === null ? "The registration cannot be read at the moment" : wrong);
        link.proof = proof;
      }
      if (socket.readyState !== socket.OPEN) return;
      const before = miners.get(miner);
      if (!before && miners.size >= o.maxMiners) return refuse("This server has no room for more miners");
      clearTimeout(timer);
      link.miner = miner;
      miners.set(miner, link);
      if (before) {
        before.replaced = true; // it may finish what it has begun
        if (!before.requests.size) before.socket.close(1000);
      }
      socket.send(JSON.stringify({ type: "ready" }));
      say(`Miner ${miner} is connected${before ? " again" : ""}`);
    });
    socket.send(JSON.stringify({ type: "hello", nonce }));
  }

  function upgrade(req, socket, head, client) {
    if (req.url !== "/m/connect" || !req.headers.host || !logins(client) || all.size >= o.maxMiners + 100) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => connected(ws, req.headers.host.toLowerCase()));
  }

  const pings = setInterval(() => {
    for (const link of all) {
      if (!link.alive) link.socket.terminate();
      link.alive = false;
      link.socket.ping();
    }
  }, o.pingMs);
  // A miner that was thrown out loses its place, and so does a mining key that its owner has replaced. When the chain cannot be
  // read, everybody stays.
  const rechecks = setInterval(async () => {
    for (const link of [...miners.values()]) {
      const stays = (await allowed(link.miner).catch(() => true)) && (!link.proof || (await contractSigned(link.miner, link.proof).catch(() => true)));
      if (!stays) link.socket.close(1008);
    }
  }, o.recheckMs);
  for (const t of [pings, rechecks]) t.unref();

  return {
    request, upgrade, connected: () => [...miners.keys()],
    close() {
      clearInterval(pings);
      clearInterval(rechecks);
      for (const link of all) link.socket.terminate();
    },
  };
}
