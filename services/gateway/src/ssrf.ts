import { lookup as dnsLookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

/** `local` is true only on a chain on this computer: plain HTTP and loopback addresses are then allowed. */
export type EndpointPolicy = { local: boolean };
export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

/** `sent` tells whether any part of the request may have reached the other side. */
export class EndpointError extends Error {
  constructor(readonly code: "endpoint_refused" | "miner_unreachable" | "miner_timeout" | "miner_bad_response", message: string, readonly sent: boolean) {
    super(message);
    this.name = "EndpointError";
  }
}

const v4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) v4.addSubnet(net, bits, "ipv4");
// Only global unicast space (2000::/3) is reachable, minus ranges inside it that embed or tunnel other addresses.
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Special = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) v6Special.addSubnet(net, bits, "ipv6");
const loopback4 = new BlockList();
loopback4.addSubnet("127.0.0.0", 8, "ipv4");

export function isAllowedAddress(ip: string, policy: EndpointPolicy): boolean {
  const family = ip.includes("%") ? 0 : isIP(ip);
  if (family === 4) return !v4.check(ip, "ipv4") || (policy.local && loopback4.check(ip, "ipv4"));
  if (family === 6) {
    if (policy.local && ip === "::1") return true;
    return v6Global.check(ip, "ipv6") && !v6Special.check(ip, "ipv6");
  }
  return false;
}

const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });
const refuse = (m: string) => new EndpointError("endpoint_refused", m, false);

/** Parses the endpoint a miner published and returns one checked address to connect to. */
export async function resolveEndpoint(endpoint: string, policy: EndpointPolicy, resolver: Resolver = systemResolver): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw refuse("Miner endpoint is not a valid URL");
  }
  if (url.protocol !== "https:" && !(policy.local && url.protocol === "http:")) throw refuse("Miner endpoint must use HTTPS");
  if (url.username || url.password) throw refuse("Miner endpoint must not contain credentials");
  if (url.search || url.hash) throw refuse("Miner endpoint must not contain a query or fragment");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
  else {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 5000);
      });
      addresses = await Promise.race([resolver(host), timeout]);
    } catch {
      throw new EndpointError("miner_unreachable", "Miner host name did not resolve", false);
    } finally {
      clearTimeout(timer);
    }
  }
  if (!addresses.length) throw new EndpointError("miner_unreachable", "Miner host name did not resolve", false);
  // One bad answer refuses the whole name: a mixed answer is what a rebinding attack looks like.
  if (!addresses.every((a) => isAllowedAddress(a.address, policy))) throw refuse("Miner endpoint resolves to a private or reserved address");
  const pick = addresses.find((a) => isIP(a.address) === 4) ?? addresses[0]!;
  return { url, address: pick.address, family: isIP(pick.address) };
}

export type PinnedRequest = {
  endpoint: string; path: string; method: "GET" | "POST"; body?: string; policy: EndpointPolicy; resolver?: Resolver;
  connectTimeoutMs?: number; timeoutMs: number; signal?: AbortSignal; accept?: string;
};
/** Connects to the exact address that was checked. Redirects are errors, never followed. */
export async function pinnedRequest(o: PinnedRequest): Promise<IncomingMessage> {
  const { url, address, family } = await resolveEndpoint(o.endpoint, o.policy, o.resolver);
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    let connected = false;
    let settled = false;
    const done = (fn: () => void) => {
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      if (!settled) fn();
      settled = true;
    };
    const req = (secure ? https : http).request({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || (secure ? 443 : 80),
      method: o.method,
      path: url.pathname.replace(/\/+$/, "") + o.path,
      agent: false,
      signal: o.signal,
      headers: {
        accept: o.accept ?? "application/json",
        "accept-encoding": "identity",
        ...(o.body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(o.body) }),
      },
      lookup: (_host, options, cb) => {
        if (options.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
      },
    });
    const fail = (e: EndpointError) => done(() => (reject(e), req.destroy()));
    const connectTimer = setTimeout(() => fail(new EndpointError("miner_unreachable", "Miner did not accept the connection in time", false)), o.connectTimeoutMs ?? 5000);
    const responseTimer = setTimeout(() => fail(new EndpointError("miner_timeout", "Miner did not answer in time", connected)), o.timeoutMs);
    req.on("socket", (s) =>
      s.once(secure ? "secureConnect" : "connect", () => {
        connected = true;
        clearTimeout(connectTimer);
      }),
    );
    req.on("error", () => fail(new EndpointError(connected ? "miner_bad_response" : "miner_unreachable", connected ? "Connection to the miner was lost" : "Could not connect to the miner", connected)));
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) return fail(new EndpointError("miner_bad_response", "Miner answered with a redirect, which is not followed", true));
      res.setTimeout(o.timeoutMs, () => res.destroy(new Error("Miner stopped sending data")));
      done(() => resolve(res));
    });
    req.end(o.body);
  });
}

/** `timeoutMs` covers the whole body: a sender that keeps the connection alive with single bytes is cut off too. */
export async function readBody(res: IncomingMessage, maxBytes: number, timeoutMs = 60_000): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    res.destroy(new Error("Body took too long"));
  }, timeoutMs);
  try {
    for await (const chunk of res) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) throw new EndpointError("miner_bad_response", "Miner response is too large", true);
      parts.push(chunk as Buffer);
    }
  } catch (e) {
    if (e instanceof EndpointError) throw e;
    if (late) throw new EndpointError("miner_timeout", "Miner did not finish its answer in time", true);
    throw new EndpointError("miner_bad_response", "Connection to the miner was lost", true);
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(parts).toString("utf8");
}
