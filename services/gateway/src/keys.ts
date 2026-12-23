import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "@infer/protocol";

export type KeyRecord = { channelId: Hex; signer: Hex; expiresAt: number };
export const KEY_PREFIX = "ik_";
export const KEY_TTL_SECONDS = 30 * 86400;
export const MAX_KEYS_PER_CHANNEL = 5;
/** A registration is remembered until its signature expires, so a signature may not be valid for long. */
export const MAX_REGISTRATION_SECONDS = 86400;
const PRUNE_SECONDS = 60;
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
type Line = KeyRecord & { key: string; used: string; usedUntil: number };

export class KeyStoreFull extends Error {}

/**
 * API keys name a (channel, signer) pair for routing and rate limits. They cannot spend: payment is always the signed
 * state. Only the sha256 of a key is kept, in memory and, with a state directory, in a journal with one line per key.
 * A channel has at most five keys; a sixth replaces the oldest.
 */
export class KeyStore {
  private keys = new Map<string, KeyRecord>();
  private byChannel = new Map<Hex, string[]>();
  private used = new Map<string, number>();
  private readonly file: string | null;
  private lines = 0;
  private prunedAt = 0;

  constructor(dir?: string, private readonly now = () => Math.floor(Date.now() / 1000), private readonly maxKeys = 100_000) {
    this.file = dir ? join(dir, "keys.jsonl") : null;
    if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!this.file || !existsSync(this.file)) return;
    const lines = readFileSync(this.file, "utf8").split("\n");
    // Every complete line ends with a newline. Text after the last one is a write that was cut off.
    lines.pop();
    for (const l of lines) this.add(JSON.parse(l) as Line);
    this.prune();
    this.compact();
  }

  /** Returns null when this registration signature was already used. */
  create(rec: Omit<KeyRecord, "expiresAt">, registration: { id: string; expiresAt: number }): { key: string; expiresAt: number } | null {
    if (this.now() - this.prunedAt >= PRUNE_SECONDS) this.prune();
    if (this.used.has(registration.id)) return null;
    if (this.keys.size >= this.maxKeys && (this.byChannel.get(rec.channelId)?.length ?? 0) < MAX_KEYS_PER_CHANNEL) throw new KeyStoreFull();
    const key = KEY_PREFIX + randomBytes(32).toString("base64url");
    const expiresAt = this.now() + KEY_TTL_SECONDS;
    const line: Line = { key: digest(key), channelId: rec.channelId, signer: rec.signer, expiresAt, used: registration.id, usedUntil: registration.expiresAt };
    if (this.file) appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    this.add(line);
    if (this.lines > 1000 && this.lines > 2 * (this.keys.size + this.used.size)) this.compact();
    return { key, expiresAt };
  }

  find(key: string): KeyRecord | null {
    const r = this.keys.get(digest(key));
    return r && r.expiresAt > this.now() ? r : null;
  }

  private add({ key, used, usedUntil, channelId, signer, expiresAt }: Line): void {
    this.lines++;
    if (used) this.used.set(used, usedUntil);
    if (!key) return;
    this.keys.set(key, { channelId, signer, expiresAt });
    const own = [...(this.byChannel.get(channelId) ?? []), key];
    while (own.length > MAX_KEYS_PER_CHANNEL) this.keys.delete(own.shift()!);
    this.byChannel.set(channelId, own);
  }
  private prune(): void {
    this.prunedAt = this.now();
    for (const [k, v] of this.keys) if (v.expiresAt <= this.prunedAt) this.keys.delete(k);
    for (const [c, own] of this.byChannel) {
      const live = own.filter((k) => this.keys.has(k));
      if (live.length) this.byChannel.set(c, live);
      else this.byChannel.delete(c);
    }
    for (const [k, v] of this.used) if (v <= this.prunedAt) this.used.delete(k);
  }
  /** Rewrites the journal with what is still needed. Signatures of replaced keys keep a line without a key. */
  private compact(): void {
    if (!this.file) return;
    const none = { key: "", channelId: "0x", signer: "0x", expiresAt: 0 } as const;
    const lines: Line[] = [
      ...[...this.used].map(([used, usedUntil]) => ({ ...none, used, usedUntil })),
      ...[...this.keys].map(([key, r]) => ({ key, ...r, used: "", usedUntil: 0 })),
    ];
    writeFileSync(`${this.file}.tmp`, lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.lines = lines.length;
  }
}

/** Fixed one-minute windows, used for verified keys and channels. IP limits use @fastify/rate-limit. */
export class MinuteLimiter {
  private hits = new Map<string, number>();
  private window = 0;
  constructor(private readonly max: number) {}
  /** Returns the number of seconds to wait, or 0 when the call is allowed. */
  take(id: string, nowMs = Date.now()): number {
    const w = Math.floor(nowMs / 60_000);
    if (w !== this.window) {
      this.window = w;
      this.hits.clear();
    }
    const n = (this.hits.get(id) ?? 0) + 1;
    this.hits.set(id, n);
    return n > this.max ? Math.max(1, Math.ceil(((w + 1) * 60_000 - nowMs) / 1000)) : 0;
  }
}
