import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { params } from "@infer/config";
import { uploadTypedData, type Hex } from "@infer/protocol";
import type { FastifyInstance } from "fastify";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp, BucketStore, DiskStore, sweep, type EvidenceChain, type Store } from "../src/app.js";
import type { WorkRetention } from "../src/chain.js";

// Well-known anvil keys.
const miner = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const CTX = { chainId: 31337, contract: `0x${"06".repeat(20)}` as Hex };
const id = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const nowS = () => Math.floor(Date.now() / 1000);

class FakeChain implements EvidenceChain {
  works = new Map<Hex, Hex>([[id(1), miner.address]]);
  commits = new Map<Hex, Hex[]>();
  retention = new Map<Hex, WorkRetention | Error>();
  clock = nowS();
  minerOf = async (w: Hex) => this.works.get(w) ?? null;
  verifyUpload: EvidenceChain["verifyUpload"] = async (m, u, signature) => (await recoverTypedDataAddress({ ...uploadTypedData(CTX, u), signature }).catch(() => "")) === m;
  committedWorks = async (h: Hex) => this.commits.get(h) ?? [];
  retentionOf = async (w: Hex) => {
    const r = this.retention.get(w) ?? { recorded: false, challengeDeadline: 0, openDispute: false };
    if (r instanceof Error) throw r;
    return r;
  };
  now = async () => this.clock;
}

/** The few S3 operations the store uses, over plain HTTP. */
async function fakeS3() {
  const objects = new Map<string, Buffer>();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const key = decodeURIComponent(url.pathname).replace(/^\/bucket\/?/, "");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256")) return res.writeHead(403).end();
    if (url.searchParams.get("list-type") === "2") {
      const keys = [...objects.keys()].filter((k) => k.startsWith(url.searchParams.get("prefix") ?? ""));
      return res.setHeader("content-type", "application/xml").end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("")}</ListBucketResult>`);
    }
    if (req.method === "PUT") return objects.set(key, Buffer.concat(chunks)), res.end();
    if (req.method === "DELETE") return objects.delete(key), res.writeHead(204).end();
    const o = objects.get(key);
    if (!o) return res.writeHead(404, { "content-type": "application/xml" }).end(req.method === "HEAD" ? undefined : "<Error><Code>NoSuchKey</Code></Error>");
    res.writeHead(200, { "content-length": o.length, "last-modified": new Date().toUTCString() }).end(req.method === "HEAD" ? undefined : o);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { objects, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/bucket`, close: () => (server.closeAllConnections(), server.close()) };
}

describe.each(["disk", "bucket"] as const)("evidence service on %s", (kind) => {
  let dir: string;
  let chain: FakeChain;
  let store: Store;
  let app: FastifyInstance;
  let s3: Awaited<ReturnType<typeof fakeS3>> | null = null;
  const bytes = Buffer.from('{"v":"infer/evidence/v1"}');
  const hash = sha(bytes);

  const open = () => buildApp({ store, chain, env: { EVIDENCE_DIR: dir, EVIDENCE_MAX_BYTES: 1_000_000, RATE_LIMIT_PER_MIN: 1000 } });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evidence-"));
    chain = new FakeChain();
    if (kind === "bucket") s3 = await fakeS3();
    store = s3 ? new BucketStore({ url: s3.url, key: "k", secret: "s", region: "auto" }) : new DiskStore(dir);
    app = await open();
  });
  afterEach(async () => {
    await app.close();
    s3?.close();
    s3 = null;
  });
  const sign = async (h: string, o: { work?: Hex; by?: typeof miner; expires?: number } = {}) => {
    const { work = id(1), by = miner, expires = nowS() + 60 } = o;
    return { "x-infer-work": work, "x-infer-expires": String(expires), "x-infer-signature": await by.signTypedData(uploadTypedData(CTX, { contentHash: `0x${h}`, workId: work, expiresAt: BigInt(expires) })) };
  };
  const put = (h: string, payload: Buffer, headers: Record<string, string> = {}) => app.inject({ method: "PUT", url: `/evidence/${h}`, payload, headers: { "content-type": "application/json", ...headers } });
  const temp = () => readdirSync(join(dir, "tmp"));

  it("stores, serves and deduplicates", async () => {
    const r = await put(hash, bytes, await sign(hash));
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ hash: `0x${hash}`, size: bytes.length });
    expect((await put(`0x${hash.toUpperCase()}`, bytes, await sign(hash))).statusCode).toBe(200);
    const g = await app.inject(`/evidence/${hash}`);
    expect(g.rawPayload).toEqual(bytes);
    expect(g.headers).toMatchObject({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff", etag: `"${hash}"` });
    const h = await app.inject({ method: "HEAD", url: `/evidence/${hash}` });
    expect([h.statusCode, h.headers["content-length"], h.payload]).toEqual([200, String(bytes.length), ""]);
    expect((await app.inject(`/evidence/${"0".repeat(64)}`)).statusCode).toBe(404);
    expect((await app.inject({ method: "HEAD", url: `/evidence/${"0".repeat(64)}` })).statusCode).toBe(404);
    expect((await app.inject("/evidence/..%2f..%2fetc%2fpasswd")).statusCode).toBe(400);
    expect(temp()).toEqual([]);
  });

  it("rejects wrong content, size and signatures without leaving files", async () => {
    const wrong = await put(hash, Buffer.from("x"), await sign(hash));
    expect([wrong.statusCode, wrong.json().error.code]).toEqual([400, "hash_mismatch"]);
    const big = Buffer.alloc(1_000_001);
    expect((await put(sha(big), big, await sign(sha(big)))).statusCode).toBe(413);
    const cases: [Record<string, string>, number, string][] = [
      [{}, 401, "signature_required"],
      [await sign(hash, { by: other }), 401, "invalid_signature"],
      [await sign(sha(big)), 401, "invalid_signature"],
      [await sign(hash, { work: id(2) }), 403, "unknown_work"],
      [await sign(hash, { expires: nowS() - 1 }), 401, "signature_expired"],
      [await sign(hash, { expires: nowS() + 90_000 }), 400, "invalid_header"],
      [{ ...(await sign(hash)), "x-infer-work": "zz" }, 400, "invalid_header"],
    ];
    for (const [headers, status, code] of cases) {
      const r = await put(hash, bytes, headers);
      expect([r.statusCode, r.json().error.code]).toEqual([status, code]);
    }
    expect((await app.inject(`/evidence/${hash}`)).statusCode).toBe(404);
    expect(temp()).toEqual([]);
  });

  it("lets anyone restore content recorded on chain", async () => {
    chain.commits.set(`0x${hash}`, [id(1)]);
    expect((await put(hash, Buffer.from("no"))).statusCode).toBe(400);
    expect((await put(hash, bytes)).statusCode).toBe(201);
    expect((await store.meta(hash))!.workIds).toEqual([id(1)]);
  });

  it("limits uploads per work, also after a restart", async () => {
    for (let i = 0; i < 16; i++) {
      const b = Buffer.from(`n${i}`);
      expect((await put(sha(b), b, await sign(sha(b)))).statusCode).toBe(201);
    }
    await app.close();
    app = await open();
    expect((await put(hash, bytes, await sign(hash))).json().error.code).toBe("too_many_uploads");
  });

  it("deletes only after the window, and never during a dispute or on errors", async () => {
    await put(hash, bytes, await sign(hash));
    const t = nowS();
    const keep = params.evidence.retentionAfterWindow;
    const at = async (r: WorkRetention | Error, now: number, clock = now) => {
      chain.retention.set(id(1), r);
      chain.clock = clock;
      return sweep(store, chain, now);
    };
    const rec = (over: Partial<WorkRetention> = {}) => ({ recorded: true, challengeDeadline: t + 100, openDispute: false, ...over });
    expect(await at(rec(), t + 100 + keep)).toEqual({ deleted: [], kept: 1, failed: 0 });
    expect(await at(rec({ openDispute: true }), t + 1e9)).toMatchObject({ kept: 1 });
    expect(await at(new Error("rpc down"), t + 1e9)).toEqual({ deleted: [], kept: 0, failed: 1 });
    expect(await at(rec({ recorded: false }), t + 86400)).toMatchObject({ kept: 1 });
    expect(await at(rec(), t + 1e9, t)).toMatchObject({ kept: 1 });
    // A second work that refers to the same bytes keeps them alive.
    chain.commits.set(`0x${hash}`, [id(2)]);
    chain.retention.set(id(2), rec({ challengeDeadline: t + 5000 }));
    expect(await at(rec(), t + 101 + keep)).toMatchObject({ kept: 1 });
    expect(await at(rec(), t + 5001 + keep)).toEqual({ deleted: [hash], kept: 0, failed: 0 });
    expect((await app.inject(`/evidence/${hash}`)).statusCode).toBe(404);
  });
});

it("discards an upload that is cut off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  const chain = new FakeChain();
  const app = await buildApp({ store: new DiskStore(dir), chain, env: { EVIDENCE_DIR: dir, EVIDENCE_MAX_BYTES: 1000, RATE_LIMIT_PER_MIN: 100 } });
  const full = Buffer.from("complete content");
  chain.commits.set(`0x${sha(full)}`, [id(1)]);
  const url = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  await new Promise<void>((done) => {
    const r = http.request({ host: url.hostname, port: url.port, method: "PUT", path: `/evidence/${sha(full)}`, headers: { "content-length": full.length } });
    r.on("error", () => done());
    r.write(full.subarray(0, 5));
    setTimeout(() => r.destroy(), 100);
  });
  await expect.poll(() => readdirSync(join(dir, "tmp"))).toEqual([]);
  expect((await app.inject(`/evidence/${sha(full)}`)).statusCode).toBe(404);
  await app.close();
});
