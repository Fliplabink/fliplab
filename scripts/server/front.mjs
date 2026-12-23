/** The only public door of a server: one port that leads to the services and, on the test network, the web app and two filtered chain RPCs. */
import http from "node:http";
import net from "node:net";

/** Reading the chain and sending signed transactions. Everything else, such as the stand-in's test commands, is refused. */
const READ = new Set([
  "eth_blockNumber", "eth_call", "eth_chainId", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice", "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getBlockReceipts",
  "eth_getBlockTransactionCountByHash", "eth_getBlockTransactionCountByNumber", "eth_getCode", "eth_getLogs", "eth_getProof", "eth_getStorageAt", "eth_getTransactionByBlockHashAndIndex",
  "eth_getTransactionByBlockNumberAndIndex", "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_maxPriorityFeePerGas", "eth_syncing", "net_version", "web3_clientVersion",
]);
const MAX_BODY = 1024 * 1024;
const MAX_BATCH = 50;
/** Not to be passed on: they belong to one connection. */
const HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

/** Counts calls per address and minute. */
export function limiter(perMinute, now = Date.now) {
  let minute = 0;
  let used = new Map();
  return (key, n = 1) => {
    const m = Math.floor(now() / 60_000);
    if (m !== minute) [minute, used] = [m, new Map()];
    const total = (used.get(key) ?? 0) + n;
    used.set(key, total);
    return total <= perMinute;
  };
}

/** Error of one JSON-RPC body, or null when it may pass. `calls` is the number of requests in it. */
export function checkRpc(text, methods) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { calls: 1, error: { code: -32700, message: "Not JSON" } };
  }
  const list = Array.isArray(body) ? body : [body];
  if (!list.length || list.length > MAX_BATCH) return { calls: 1, error: { code: -32600, message: `A batch has 1 to ${MAX_BATCH} requests` } };
  const bad = list.find((r) => !r || typeof r !== "object" || !methods.has(r.method));
  if (bad !== undefined) return { calls: list.length, id: bad?.id ?? null, error: { code: -32601, message: "This method is not offered here" } };
  return { calls: list.length, error: null };
}

/**
 * `services` maps a name to its local port, reached at /s/<name>/. `rpc` and `away` are the ports of the two chains, `web`
 * the web app; without them those paths do not exist. `hops` is the number of proxies in front of this one, `health` answers
 * GET /health, `deployment` the contract addresses. `pages` maps a path to a handler of its own. `relay` takes everything under /m/.
 */
export function createFront({ services, rpc, away, web, hops = 0, health, deployment = () => null, pages = {}, relay, rpcPerMinute = 1200 }) {
  const allow = limiter(rpcPerMinute);
  const chains = {
    ...(rpc ? { "/rpc": { port: rpc, methods: new Set([...READ, "eth_sendRawTransaction"]) } } : {}),
    ...(away ? { "/robinhood-stand-in": { port: away, methods: READ } } : {}),
  };

  const forwarded = (req) => [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ");
  const client = (req) => forwarded(req).split(",").map((s) => s.trim()).at(-1 - hops) ?? req.socket.remoteAddress;
  const answer = (res, status, body, headers = {}) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  /** The local port and path a request goes to. */
  const target = (url) => {
    const m = /^\/s\/([a-z-]+)(\/.*|\?.*)?$/.exec(url);
    if (!m) return web ? { port: web, path: url } : null;
    if (!Object.hasOwn(services, m[1])) return null;
    const rest = m[2] ?? "/";
    return { port: services[m[1]], path: rest.startsWith("/") ? rest : `/${rest}` };
  };
  const headersFor = (req) => {
    const h = { ...req.headers, "x-forwarded-for": forwarded(req) };
    for (const k of HOP) delete h[k];
    return h;
  };

  function pass(req, res, to) {
    const out = http.request({ host: "127.0.0.1", port: to.port, method: req.method, path: to.path, headers: headersFor(req) }, (r) => {
      const h = { ...r.headers };
      for (const k of HOP) delete h[k];
      res.writeHead(r.statusCode, h);
      r.pipe(res);
      r.on("error", () => res.destroy());
    });
    out.on("error", () => answer(res, 503, { error: { code: "starting", message: "This part is not running yet. Try again in a minute." } }, { "retry-after": "30" }));
    res.on("close", () => out.destroy());
    req.pipe(out);
  }

  async function passRpc(req, res, chain) {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") return res.writeHead(204, { ...cors, "access-control-max-age": "86400" }).end();
    if (req.method !== "POST") return answer(res, 405, { error: "Send JSON-RPC with POST" }, { ...cors, allow: "POST" });
    const fail = (status, error, id = null) => answer(res, status, { jsonrpc: "2.0", id, error }, cors);
    const parts = [];
    let size = 0;
    for await (const p of req) {
      size += p.length;
      if (size > MAX_BODY) return fail(413, { code: -32600, message: "The request is too large" });
      parts.push(p);
    }
    const body = Buffer.concat(parts);
    const { calls, error, id } = checkRpc(body.toString("utf8"), chain.methods);
    if (!allow(client(req), calls)) return fail(429, { code: -32005, message: "Too many requests. Wait a minute." });
    if (error) return fail(200, error, id);
    const out = http.request({ host: "127.0.0.1", port: chain.port, method: "POST", path: "/", headers: { "content-type": "application/json", "content-length": body.length }, timeout: 30_000 }, (r) => {
      res.writeHead(r.statusCode, { "content-type": "application/json", ...cors });
      r.pipe(res);
      r.on("error", () => res.destroy());
    });
    out.on("timeout", () => out.destroy(new Error("timeout")));
    out.on("error", () => fail(503, { code: -32000, message: "The chain is not answering" }));
    out.end(body);
  }

  const server = http.createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (Object.hasOwn(pages, path)) return void Promise.resolve(pages[path](req, res)).catch(() => res.destroy());
    if (path === "/health") return void health().then((h) => answer(res, h.ok ? 200 : 503, h), () => answer(res, 503, { ok: false }));
    if (path === "/deployment.json") return answer(res, deployment() ? 200 : 503, deployment(), { "access-control-allow-origin": "*" });
    if (Object.hasOwn(chains, path)) return void passRpc(req, res, chains[path]).catch(() => res.destroy());
    if (relay && path.startsWith("/m/")) return void relay.request(req, res, client(req)).catch(() => res.destroy());
    const to = target(req.url);
    if (!to) return answer(res, 404, { error: "Nothing here" });
    pass(req, res, to);
  });
  server.on("upgrade", (req, socket, head) => {
    if (relay && req.url.startsWith("/m/")) return relay.upgrade(req, socket, head, client(req));
    const to = target(req.url);
    if (!to || to.port !== services.marketplace) return socket.destroy();
    const out = net.connect(to.port, "127.0.0.1", () => {
      const h = { ...headersFor(req), connection: "Upgrade", upgrade: "websocket" };
      out.write(`GET ${to.path} HTTP/1.1\r\n${Object.entries(h).flatMap(([k, v]) => [v].flat().map((x) => `${k}: ${x}\r\n`)).join("")}\r\n`);
      out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    for (const s of [out, socket]) {
      s.on("error", () => (out.destroy(), socket.destroy()));
      s.on("close", () => (out.destroy(), socket.destroy()));
    }
  });
  return server;
}
