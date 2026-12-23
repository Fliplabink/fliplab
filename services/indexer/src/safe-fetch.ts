import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(net, bits, "ipv4");

/** Only 2000::/3 is public IPv6; inside it, transition and documentation ranges can hide a private IPv4 target. */
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blockedV6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  if (family === 6) return globalV6.check(ip, "ipv6") && !blockedV6.check(ip, "ipv6");
  return false;
}

export type SafeFetchOptions = { allowPrivate: boolean; timeoutMs?: number; maxBytes?: number };

/**
 * GET for URLs that strangers put on-chain. HTTPS only, no redirects, bounded time and size, and the address that
 * was checked is the address that is dialled (the check runs inside the socket's own DNS lookup).
 */
export function safeGetJson(raw: string, opts: SafeFetchOptions): Promise<unknown> {
  const { allowPrivate, timeoutMs = 5000, maxBytes = 1_000_000 } = opts;
  return new Promise((resolve, reject) => {
    let url: URL;
    try { url = new URL(raw); } catch { return reject(new Error("Invalid URL")); }
    if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) return reject(new Error("Only https URLs are allowed"));
    if (url.username || url.password) return reject(new Error("Credentials in the URL are not allowed"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // Node skips `lookup` for literal addresses, so those are checked here.
    if (isIP(host) && !allowPrivate && !isPublicAddress(host)) return reject(new Error("Address is not public"));

    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "GET", agent: false, headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs),
      lookup: (hostname, options, cb) => dnsLookup(hostname, { ...options, all: true }, (err, list) => {
        if (err) return cb(err, "", 0);
        const ok = allowPrivate ? list : list.filter((x) => isPublicAddress(x.address));
        if (ok.length === 0 || ok.length !== list.length) return cb(new Error("Address is not public"), "", 0);
        if (options.all) return cb(null, ok as never, 0);
        cb(null, ok[0]!.address, ok[0]!.family);
      }),
    }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) { reject(new Error("Response is too large")); res.destroy(); } else chunks.push(c);
      });
      res.on("error", reject);
      res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("Response is not JSON")); } });
    });
    req.on("error", reject);
    req.end();
  });
}
