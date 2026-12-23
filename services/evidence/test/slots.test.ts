import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "@infer/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp, DiskStore, type AppOptions, type EvidenceChain } from "../src/app.js";

const id = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const minerOf = (work: Hex): Hex => `0x${work.slice(-40)}`;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const committed = Array.from({ length: 20 }, (_, i) => sha(`old${i}`));
/** The signature check has its own tests. Here every work belongs to its own miner. */
const chain: EvidenceChain = {
  minerOf: async (w) => minerOf(w), verifyUpload: async () => true,
  committedWorks: async (h) => (committed.includes(h.slice(2)) ? [id(9)] : []),
  retentionOf: async () => ({ recorded: true, challengeDeadline: 0, openDispute: false }), now: async () => 0,
};
vi.setConfig({ testTimeout: 30_000 });
let app: FastifyInstance;
let port: number;
let sockets: net.Socket[];
let drip: NodeJS.Timeout;
const open = async (limits?: AppOptions["limits"]) => {
  const dir = mkdtempSync(join(tmpdir(), "slots-"));
  app = await buildApp({ store: new DiskStore(dir), chain, limits, env: { EVIDENCE_DIR: dir, EVIDENCE_MAX_BYTES: 1_000_000, RATE_LIMIT_PER_MIN: 300 } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
};
beforeEach(() => {
  sockets = [];
  drip = setInterval(() => sockets.forEach((s) => s.writable && s.write("a")), 100);
});
afterEach(async () => {
  clearInterval(drip);
  sockets.forEach((s) => s.destroy());
  await app.close();
});
const signed = (work: Hex) => ({ "x-infer-work": work, "x-infer-expires": String(Math.floor(Date.now() / 1000) + 60), "x-infer-signature": `0x${"11".repeat(65)}` });
/** Announces a large body and sends one byte now and then. Resolves to what the server answered, if anything. */
function slowPut(hash: string, headers: Record<string, string> = {}) {
  const s = net.connect(port, "127.0.0.1");
  const state = { text: "", closed: false };
  s.on("data", (d) => (state.text += d));
  s.on("error", () => {});
  s.on("close", () => (state.closed = true));
  s.write(`PUT /evidence/${hash} HTTP/1.1\r\nHost: x\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}Content-Length: 900000\r\n\r\na`);
  sockets.push(s);
  return state;
}
const put = async (body: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${port}/evidence/${sha(body)}`, { method: "PUT", body, headers })).status;
/** Waits until the server has answered 503 to exactly this many. */
const refused = (list: { text: string }[], n: number) => vi.waitFor(() => expect(list.filter((s) => s.text.includes(" 503 "))).toHaveLength(n), 8_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("slow uploads without a signature do not keep a miner from storing evidence", async () => {
  await open();
  const slow = committed.slice(0, 16).map((h) => slowPut(h));
  await refused(slow, 14);
  expect(await put('{"new":1}', signed(id(1)))).toBe(201);
});

it("one miner cannot take every slot of the others", async () => {
  await open();
  const slow = Array.from({ length: 12 }, (_, i) => slowPut(sha(`x${i}`), signed(id(1))));
  await refused(slow, 8);
  expect(await put("a", signed(id(1)))).toBe(503);
  expect(await put("a", signed(id(2)))).toBe(201);
});

it("cuts off a slow sender and frees its slot", async () => {
  await open({ graceMs: 1500, unsigned: 1 });
  const slow = slowPut(committed[0]!);
  await wait(700);
  expect(await put("old1")).toBe(503);
  await vi.waitFor(() => expect(slow.text).toContain("too_slow"), 8_000);
  await vi.waitFor(() => expect(slow.closed).toBe(true), 8_000);
  expect(await put("old1")).toBe(201);
});

it("answers a restore of stored content without waiting for the body", async () => {
  await open({ graceMs: 500 });
  expect(await put("old0")).toBe(201);
  const again = slowPut(committed[0]!);
  await vi.waitFor(() => expect(again.text).toContain(" 200 "), 8_000);
  await vi.waitFor(() => expect(again.closed).toBe(true), 8_000);
});
