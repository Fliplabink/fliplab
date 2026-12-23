import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contractNames, getChain, type Deployment } from "@infer/config";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, Cooldowns, ipGroup, loadEnv, type Sender } from "../src/app.js";

const deployment = { chainId: 31337, startBlock: 0, deployedAt: 0, dealTokens: [], contracts: Object.fromEntries(contractNames.map((n) => [n, `0x${"11".repeat(20)}`])) } as Deployment;
const A = `0x${"aa".repeat(20)}`;
const B = `0x${"bb".repeat(20)}`;
const newDir = () => mkdtempSync(join(tmpdir(), "faucet-"));
let app: FastifyInstance | undefined;
afterEach(async () => void (await app?.close()));

async function start(o: { dir?: string; sender?: Partial<Sender>; chainId?: number } = {}) {
  const sent: string[] = [];
  app = await buildApp({
    env: { chain: getChain(o.chainId ?? 31337), deployment, FAUCET_AMOUNT: 5n, FAUCET_COOLDOWN_SECONDS: 100, FAUCET_STATE_DIR: o.dir ?? newDir(), RATE_LIMIT_PER_MIN: 100 },
    sender: { chainId: async () => 31337, send: async (to) => (sent.push(to), { txHash: "0x01", status: "confirmed" }), ...o.sender },
  });
  const ask = (address: unknown, ip = "1.1.1.1") => app!.inject({ method: "POST", url: "/v1/faucet", payload: { address }, remoteAddress: ip });
  return { sent, ask };
}

describe("faucet", () => {
  it("grants once per address and per network", async () => {
    const dir = newDir();
    const { ask, sent } = await start({ dir });
    const r = await ask(A);
    expect(r.json()).toMatchObject({ txHash: "0x01", status: "confirmed", amount: "5", chainId: 31337 });
    expect((await ask(A, "2.2.2.2")).json().error).toMatchObject({ code: "cooldown", retryAt: expect.any(Number) });
    expect((await ask(B, "1.1.1.1")).statusCode).toBe(429);
    expect((await ask(B, "3.3.3.3")).statusCode).toBe(200);
    expect(sent).toEqual([A, B]);
    const file = readFileSync(join(dir, "cooldowns.json"), "utf8");
    for (const s of [A, "1.1.1.1"]) expect(file).not.toContain(s);
    await app!.close();
    expect((await (await start({ dir })).ask(A, "9.9.9.9")).statusCode).toBe(429);
  });
  it("sends one grant for simultaneous requests", async () => {
    const { ask, sent } = await start();
    const codes = (await Promise.all([ask(A), ask(A), ask(A, "4.4.4.4")])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 429, 429]);
    expect(sent).toHaveLength(1);
  });
  it("frees the slot when the transfer fails", async () => {
    let fail = true;
    const { ask } = await start({ sender: { send: async () => { if (fail) throw new Error("empty"); return { txHash: "0x02", status: "pending" }; } } });
    expect((await ask(A)).json().error.code).toBe("transfer_failed");
    fail = false;
    expect((await ask(A)).json()).toMatchObject({ status: "pending" });
  });
  it("validates the address", async () => {
    const { ask } = await start();
    for (const bad of ["x", undefined, `0x${"00".repeat(20)}`]) expect((await ask(bad)).statusCode).toBe(400);
  });
  it("refuses mainnet from the configuration and from the RPC", async () => {
    await expect(start({ chainId: 4663 })).rejects.toThrow(/does not run on chain 4663/);
    await expect(start({ sender: { chainId: async () => 4663 } })).rejects.toThrow(/does not run on chain 4663/);
    expect(() => loadEnv({ CHAIN_ID: "4663" })).toThrow(/does not run on chain 4663/);
    expect(() => loadEnv({})).toThrow(/does not run/);
    expect(() => loadEnv({ CHAIN_ID: "31337", RPC_URL: "http://x.example", DEPLOYMENTS_JSON: "{}", FAUCET_KEY: "hunter2" })).toThrow(/^(?!.*hunter2).*FAUCET_KEY/);
  });
});
it("groups IPv6 addresses by /64 and expires old entries", () => {
  expect(ipGroup("::ffff:1.2.3.4")).toBe("1.2.3.4");
  expect(ipGroup("2001:db8:0:1:aaaa::1")).toBe(ipGroup("2001:0db8::1:bbbb:0:0:2"));
  expect(ipGroup("2001:db8:0:2::1")).not.toBe(ipGroup("2001:db8:0:1::1"));
  let now = 1000;
  const c = new Cooldowns(newDir(), 10, () => now);
  expect(c.reserve(A, "1.1.1.1")).toBeNull();
  expect(c.reserve(A, "1.1.1.1")).toBe(1010);
  now = 1010;
  expect(c.reserve(A, "1.1.1.1")).toBeNull();
});
