import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/** What is known about a stored object apart from its bytes. `workIds` are the works its uploader named. */
export type Meta = { workIds: string[]; storedAt: number; size: number };
export type StoredObject = { hash: string; meta: Meta };

/** Content-addressed: `hash` is 64 lower-case hex characters. `put` receives a finished file whose hash was checked. */
export interface Store {
  meta(hash: string): Promise<Meta | null>;
  read(hash: string): Promise<{ size: number; stream: Readable } | null>;
  /** Makes the file visible under `hash`; `file` no longer exists afterwards. */
  put(hash: string, file: string, meta: Meta): Promise<void>;
  setMeta(hash: string, meta: Meta): Promise<void>;
  remove(hash: string): Promise<void>;
  list(): AsyncIterable<StoredObject>;
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

export class DiskStore implements Store {
  constructor(private readonly root: string) {}
  private dir(hash: string) {
    return join(this.root, "objects", hash.slice(0, 2));
  }
  private path(hash: string) {
    return join(this.dir(hash), hash);
  }
  async meta(hash: string): Promise<Meta | null> {
    try {
      const { size } = await stat(this.path(hash));
      const m = JSON.parse(await readFile(`${this.path(hash)}.json`, "utf8")) as Meta;
      return { ...m, size };
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  async read(hash: string) {
    const m = await this.meta(hash);
    return m && { size: m.size, stream: createReadStream(this.path(hash)) };
  }
  async put(hash: string, file: string, meta: Meta) {
    await mkdir(this.dir(hash), { recursive: true });
    await this.setMeta(hash, meta); // written first: an object is visible only once both files exist
    await rename(file, this.path(hash));
  }
  async setMeta(hash: string, meta: Meta) {
    const tmp = `${this.path(hash)}.json.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
    await writeFile(tmp, JSON.stringify(meta));
    await rename(tmp, `${this.path(hash)}.json`);
  }
  async remove(hash: string) {
    await unlink(this.path(hash)).catch((e: unknown) => {
      if (!missing(e)) throw e;
    });
    await rm(`${this.path(hash)}.json`, { force: true });
  }
  async *list() {
    const base = join(this.root, "objects");
    const dirs = await readdir(base).catch((e: unknown) => (missing(e) ? [] : Promise.reject(e)));
    for (const d of dirs)
      for (const name of await readdir(join(base, d)))
        if (/^[0-9a-f]{64}$/.test(name)) {
          const meta = await this.meta(name);
          if (meta) yield { hash: name, meta };
        }
  }
}

export type BucketOptions = { url: string; key: string; secret: string; region: string };
/** Any S3-compatible bucket. The bytes are hashed in a local file first, so a wrong upload never reaches the bucket. */
export class BucketStore implements Store {
  private readonly s3: S3Client;
  private readonly bucket: string;
  constructor(o: BucketOptions) {
    const u = new URL(o.url);
    const parts = u.pathname.split("/").filter(Boolean);
    this.bucket = parts.pop() ?? "";
    if (!this.bucket) throw new Error("EVIDENCE_BUCKET_URL must end with the bucket name");
    this.s3 = new S3Client({
      endpoint: `${u.origin}${parts.length ? `/${parts.join("/")}` : ""}`, region: o.region, forcePathStyle: true,
      credentials: { accessKeyId: o.key, secretAccessKey: o.secret },
      requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED", // not every compatible service has the newer checksums
    });
  }
  private readonly object = (hash: string) => ({ Bucket: this.bucket, Key: `objects/${hash}` });
  private readonly metaKey = (hash: string) => ({ Bucket: this.bucket, Key: `meta/${hash}.json` });
  private async orNull<T>(p: Promise<T>): Promise<T | null> {
    try {
      return await p;
    } catch (e) {
      if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async meta(hash: string): Promise<Meta | null> {
    const head = await this.orNull(this.s3.send(new HeadObjectCommand(this.object(hash))));
    if (!head) return null;
    const m = await this.orNull(this.s3.send(new GetObjectCommand(this.metaKey(hash))));
    const saved = m?.Body ? (JSON.parse(await m.Body.transformToString()) as Meta) : { workIds: [], storedAt: Math.floor((head.LastModified?.getTime() ?? Date.now()) / 1000) };
    return { ...saved, size: head.ContentLength ?? 0 };
  }
  async read(hash: string) {
    const r = await this.orNull(this.s3.send(new GetObjectCommand(this.object(hash))));
    return r?.Body ? { size: r.ContentLength ?? 0, stream: r.Body as Readable } : null;
  }
  async put(hash: string, file: string, meta: Meta) {
    await this.setMeta(hash, meta);
    await this.s3.send(new PutObjectCommand({ ...this.object(hash), Body: createReadStream(file), ContentLength: meta.size, ContentType: "application/octet-stream" }));
    await unlink(file);
  }
  async setMeta(hash: string, meta: Meta) {
    await this.s3.send(new PutObjectCommand({ ...this.metaKey(hash), Body: JSON.stringify(meta), ContentType: "application/json" }));
  }
  async remove(hash: string) {
    await this.s3.send(new DeleteObjectCommand(this.object(hash)));
    await this.s3.send(new DeleteObjectCommand(this.metaKey(hash)));
  }
  async *list() {
    let token: string | undefined;
    do {
      const r = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: "objects/", ContinuationToken: token }));
      for (const o of r.Contents ?? []) {
        const hash = o.Key?.slice("objects/".length) ?? "";
        const meta = /^[0-9a-f]{64}$/.test(hash) ? await this.meta(hash) : null;
        if (meta) yield { hash, meta };
      }
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
  }
}
