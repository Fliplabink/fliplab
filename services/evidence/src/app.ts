import { Socket } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { isHash, type Hex } from "@infer/protocol";
import type { EvidenceChain } from "./chain.js";
import type { Env } from "./env.js";
import { BucketStore, DiskStore, type Store } from "./store.js";

export { loadEnv, type Env } from "./env.js";
export { ChainReader, makeClient, type EvidenceChain } from "./chain.js";
export { BucketStore, DiskStore, type Store } from "./store.js";
export { sweep } from "./retention.js";

export const VERSION = "0.1.0";
const MAX_UPLOADS_PER_WORK = 16;
/**
 * Upload slots. Uploads without a signature have their own few, so that strangers cannot keep miners from storing
 * evidence, and one address or one miner cannot take them all.
 */
const LIMITS = {
  unsigned: 4, unsignedPerAddress: 2, signed: 12, signedPerMiner: 4,
  /** After the grace period a sender must have kept up this rate on average. */
  graceMs: 10_000, minBytesPerSecond: 32 * 1024, totalMs: 600_000,
};
/** Signed uploads must expire within a day, so a leaked signature is not useful for long. */
const MAX_SIGNATURE_AGE = 86400;

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
export const makeStore = (env: Pick<Env, "EVIDENCE_DIR" | "EVIDENCE_BUCKET_URL" | "EVIDENCE_BUCKET_KEY" | "EVIDENCE_BUCKET_SECRET" | "EVIDENCE_BUCKET_REGION">): Store =>
  env.EVIDENCE_BUCKET_URL
    ? new BucketStore({ url: env.EVIDENCE_BUCKET_URL, key: env.EVIDENCE_BUCKET_KEY!, secret: env.EVIDENCE_BUCKET_SECRET!, region: env.EVIDENCE_BUCKET_REGION })
    : new DiskStore(env.EVIDENCE_DIR);

export type AppOptions = {
  store: Store; chain: EvidenceChain; logger?: boolean; limits?: Partial<typeof LIMITS>;
  env: Pick<Env, "EVIDENCE_DIR" | "EVIDENCE_MAX_BYTES" | "RATE_LIMIT_PER_MIN"> & Partial<Pick<Env, "TRUST_PROXY_HOPS">>;
};
export async function buildApp({ env, store, chain, logger = false, limits: over }: AppOptions): Promise<FastifyInstance> {
  const limits = { ...LIMITS, ...over };
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  const tmp = join(env.EVIDENCE_DIR, "tmp");
  mkdirSync(tmp, { recursive: true });
  for (const f of readdirSync(tmp)) rmSync(join(tmp, f), { force: true }); // unfinished uploads from an earlier run
  const app = Fastify({
    logger: logger ? { level: "info", serializers: { req: (r: FastifyRequest) => ({ method: r.method, url: r.url }), res: (r) => ({ statusCode: r.statusCode }) } } : false,
    exposeHeadRoutes: false,
    requestTimeout: limits.totalMs,
    trustProxy: hops ? (_address: string, hop: number) => hop < hops : false,
  });
  // Bodies are always raw bytes, whatever the content type says; the handler reads the stream itself.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
  await app.register(cors, { origin: "*", methods: ["GET", "HEAD"] });
  await app.register(rateLimit, { global: true, max: env.RATE_LIMIT_PER_MIN, timeWindow: 60_000, errorResponseBuilder: (_r, ctx) => new HttpError(429, "rate_limited", `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} s`) });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error({ name: err instanceof Error ? err.name : "unknown" }, "request failed");
    return reply.status(status).send({ error: status < 500 ? { code: "invalid_request", message: (err as Error).message } : { code: "internal_error", message: "Internal error" } });
  });
  // An answer can go out before the body has ended. Node drops the rest; a sender that does not finish soon is cut off.
  app.addHook("onRequest", async ({ raw }, reply) => {
    const { socket } = raw; // detached from the request once the answer is out
    reply.raw.once("finish", () => {
      if (raw.complete || !(socket instanceof Socket)) return; // an injected request has no real connection
      const cut = setTimeout(() => raw.complete || socket.destroy(), Math.min(limits.graceMs, 5000));
      socket.once("close", () => clearTimeout(cut));
    });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "not_found", message: "No such route" } }));

  const parseHash = (s: string): string => {
    const h = s.replace(/^0x/, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) throw new HttpError(400, "invalid_hash", "The hash must be 64 hex characters");
    return h;
  };
  const uploads = new Map<string, number>();
  const slots = new Map<string, number>();
  /** Takes one slot of each kind, or none at all. */
  function takeSlots(...wanted: [name: string, max: number][]): () => void {
    if (wanted.some(([name, max]) => (slots.get(name) ?? 0) >= max)) throw new HttpError(503, "busy", "Too many uploads at once. Try again shortly");
    const move = (by: number) => {
      for (const [name] of wanted) {
        const n = (slots.get(name) ?? 0) + by;
        if (n) slots.set(name, n);
        else slots.delete(name);
      }
    };
    move(1);
    return () => move(-1);
  }

  /** Returns the work the upload belongs to and, for a signed upload, the miner. Throws when it is not allowed. */
  async function authorise(req: FastifyRequest, hash: string): Promise<{ work: Hex; miner: Hex | null }> {
    const contentHash: Hex = `0x${hash}`;
    const h = req.headers;
    const [work, expires, signature] = [h["x-infer-work"], h["x-infer-expires"], h["x-infer-signature"]];
    if (signature !== undefined) {
      if (!isHash(work) || typeof expires !== "string" || !/^\d{1,12}$/.test(expires) || typeof signature !== "string" || !/^0x([0-9a-fA-F]{2}){1,2048}$/.test(signature))
        throw new HttpError(400, "invalid_header", "x-infer-work, x-infer-expires and x-infer-signature must be a work id, a unix time and a signature");
      const now = Date.now() / 1000;
      if (Number(expires) <= now) throw new HttpError(401, "signature_expired", "The upload signature has expired");
      if (Number(expires) > now + MAX_SIGNATURE_AGE) throw new HttpError(400, "invalid_header", "x-infer-expires is more than a day away");
      const miner = await chain.minerOf(work);
      if (!miner) throw new HttpError(403, "unknown_work", "No registered miner has this work on chain");
      if (!(await chain.verifyUpload(miner, { contentHash, workId: work, expiresAt: BigInt(expires) }, signature as Hex))) throw new HttpError(401, "invalid_signature", "The upload is not signed by the miner of this work");
      if ((uploads.get(work.toLowerCase()) ?? 0) >= MAX_UPLOADS_PER_WORK) throw new HttpError(429, "too_many_uploads", "This work has reached its upload limit");
      return { work, miner };
    }
    const committed = await chain.committedWorks(contentHash);
    if (!committed.length) throw new HttpError(401, "signature_required", "Only content whose hash is already recorded on chain can be uploaded without a miner signature");
    return { work: committed[0]!, miner: null };
  }

  /** Writes to a private file while hashing. Resolves only when the bytes match `hash`. */
  async function receive(body: Readable, hash: string): Promise<{ file: string; size: number }> {
    const file = join(tmp, randomUUID());
    const digest = createHash("sha256");
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > env.EVIDENCE_MAX_BYTES) return cb(new HttpError(413, "body_too_large", `Evidence is limited to ${env.EVIDENCE_MAX_BYTES} bytes`));
        digest.update(chunk);
        cb(null, chunk);
      },
    });
    const start = Date.now();
    const pace = setInterval(() => {
      const ms = Date.now() - start;
      if (ms > limits.totalMs || (ms > limits.graceMs && size < (limits.minBytesPerSecond * ms) / 1000)) check.destroy(new HttpError(408, "too_slow", "The upload was too slow"));
    }, Math.min(1000, limits.graceMs));
    try {
      await pipeline(body, check, createWriteStream(file, { flags: "wx", mode: 0o600, flush: true }));
      if (size === 0) throw new HttpError(400, "empty_body", "The body is empty");
      if (digest.digest("hex") !== hash) throw new HttpError(400, "hash_mismatch", "The bytes do not have this sha256 hash");
      return { file, size };
    } catch (e) {
      await rm(file, { force: true });
      if (e instanceof HttpError) throw e;
      throw (e as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE" ? new HttpError(400, "aborted", "The upload was cut off") : e;
    } finally {
      clearInterval(pace);
    }
  }

  app.get("/health", { config: { rateLimit: false } }, async () => ({ ok: true, service: "evidence", version: VERSION }));

  app.put<{ Params: { hash: string }; Body: Readable | undefined }>("/evidence/:hash", async (req, reply) => {
    const hash = parseHash(req.params.hash);
    if (Number(req.headers["content-length"] ?? 0) > env.EVIDENCE_MAX_BYTES) throw new HttpError(413, "body_too_large", `Evidence is limited to ${env.EVIDENCE_MAX_BYTES} bytes`);
    const { work, miner } = await authorise(req, hash);
    const remember = async (size: number, file?: string): Promise<boolean> => {
      const existing = await store.meta(hash);
      const workIds = [...new Set([...(existing?.workIds ?? []), work.toLowerCase()])];
      const meta = { workIds, storedAt: existing?.storedAt ?? Math.floor(Date.now() / 1000), size };
      if (existing) await store.setMeta(hash, meta);
      else if (file) await store.put(hash, file, meta);
      return !!existing;
    };
    if (!miner) {
      // Restoring what is already here needs no bytes.
      const existing = await store.meta(hash);
      if (existing) {
        await remember(existing.size);
        return reply.status(200).send({ hash: `0x${hash}`, size: existing.size });
      }
    }
    const release = miner
      ? takeSlots(["signed", limits.signed], [`miner:${miner.toLowerCase()}`, limits.signedPerMiner])
      : takeSlots(["unsigned", limits.unsigned], [`address:${req.ip}`, limits.unsignedPerAddress]);
    try {
      const { file, size } = await receive(req.body ?? req.raw, hash);
      try {
        const existed = await remember(size, file);
        if (!existed) uploads.set(work.toLowerCase(), (uploads.get(work.toLowerCase()) ?? 0) + 1);
        return await reply.status(existed ? 200 : 201).send({ hash: `0x${hash}`, size });
      } finally {
        await rm(file, { force: true });
      }
    } finally {
      release();
    }
  });

  const headers = (hash: string, size: number) => ({
    "content-type": "application/octet-stream", "content-length": size, etag: `"${hash}"`, "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "content-disposition": `attachment; filename="${hash}"`,
  });
  const gone = () => new HttpError(404, "not_found", "No evidence is stored under this hash");
  app.head<{ Params: { hash: string } }>("/evidence/:hash", async (req, reply) => {
    const hash = parseHash(req.params.hash);
    const m = await store.meta(hash);
    if (!m) throw gone();
    return reply.headers(headers(hash, m.size)).send();
  });
  app.get<{ Params: { hash: string } }>("/evidence/:hash", async (req, reply) => {
    const hash = parseHash(req.params.hash);
    const o = await store.read(hash);
    if (!o) throw gone();
    return reply.headers(headers(hash, o.size)).send(o.stream);
  });

  for await (const { meta } of store.list()) for (const w of meta.workIds) uploads.set(w, (uploads.get(w) ?? 0) + 1);
  return app;
}
