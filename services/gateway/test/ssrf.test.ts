import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { isAllowedAddress, pinnedRequest, readBody, resolveEndpoint } from "../src/ssrf.js";

const prod = { local: false };
const local = { local: true };
const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));
async function serve(h: http.RequestListener) {
  const s = http.createServer(h);
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return (s.address() as AddressInfo).port;
}

describe("address policy", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fe80::1%eth0", "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "nonsense",
  ])("refuses %s", (ip) => expect(isAllowedAddress(ip, prod)).toBe(false));
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"])("allows %s", (ip) => expect(isAllowedAddress(ip, prod)).toBe(true));
  it("allows only loopback on the demo chain", () => {
    expect(isAllowedAddress("127.0.0.1", local)).toBe(true);
    expect(isAllowedAddress("::1", local)).toBe(true);
    expect(isAllowedAddress("10.0.0.1", local)).toBe(false);
    expect(isAllowedAddress("169.254.169.254", local)).toBe(false);
  });
});

describe("endpoint resolution", () => {
  const to = (...a: string[]) => async () => a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  it("needs https outside the demo chain", async () => {
    await expect(resolveEndpoint("http://miner.example", prod, to("8.8.8.8"))).rejects.toThrow(/HTTPS/);
    await expect(resolveEndpoint("file:///etc/passwd", local)).rejects.toThrow(/HTTPS/);
  });
  it("refuses credentials, queries and disguised loopback", async () => {
    await expect(resolveEndpoint("https://a:b@miner.example", prod, to("8.8.8.8"))).rejects.toThrow(/credentials/);
    await expect(resolveEndpoint("https://miner.example/?x=1", prod, to("8.8.8.8"))).rejects.toThrow(/query/);
    for (const u of ["https://127.1", "https://0x7f000001", "https://2130706433", "https://[::1]", "https://[::ffff:127.0.0.1]"]) await expect(resolveEndpoint(u, prod)).rejects.toThrow(/private/);
  });
  it("refuses a name when any address is private", async () => {
    await expect(resolveEndpoint("https://miner.example", prod, to("8.8.8.8", "127.0.0.1"))).rejects.toThrow(/private/);
    expect((await resolveEndpoint("https://miner.example", prod, to("8.8.8.8"))).address).toBe("8.8.8.8");
  });
});

describe("pinned requests", () => {
  it("connects to the checked address and never resolves twice", async () => {
    const port = await serve((req, res) => res.end(req.headers.host + req.url!));
    let calls = 0;
    const resolver = async () => (calls++, [{ address: "127.0.0.1", family: 4 }]);
    const res = await pinnedRequest({ endpoint: `http://miner.invalid:${port}/base/`, path: "/info", method: "GET", policy: local, resolver, timeoutMs: 2000 });
    expect(await readBody(res, 1000)).toBe(`miner.invalid:${port}/base/info`);
    expect(calls).toBe(1);
  });
  it("does not follow redirects", async () => {
    const port = await serve((_q, res) => res.writeHead(302, { location: "http://169.254.169.254/" }).end());
    await expect(pinnedRequest({ endpoint: `http://127.0.0.1:${port}`, path: "/", method: "GET", policy: local, timeoutMs: 2000 })).rejects.toThrow(/redirect/);
  });
  it("limits size and time, and says whether anything was sent", async () => {
    const big = await serve((_q, res) => res.end("x".repeat(5000)));
    const r = await pinnedRequest({ endpoint: `http://127.0.0.1:${big}`, path: "/", method: "GET", policy: local, timeoutMs: 2000 });
    await expect(readBody(r, 1000)).rejects.toThrow(/too large/);
    const slow = await serve(() => {});
    await expect(pinnedRequest({ endpoint: `http://127.0.0.1:${slow}`, path: "/", method: "GET", policy: local, timeoutMs: 100 })).rejects.toMatchObject({ code: "miner_timeout", sent: true });
    await expect(pinnedRequest({ endpoint: "http://127.0.0.1:1", path: "/", method: "GET", policy: local, timeoutMs: 1000 })).rejects.toMatchObject({ code: "miner_unreachable", sent: false });
  });
});
