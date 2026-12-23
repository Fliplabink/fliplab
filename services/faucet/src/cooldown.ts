import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join } from "node:path";

type Saved = { salt: string; until: [string, number][] };

/** One IPv6 customer usually holds a /64, so addresses are grouped by their first four groups. */
export function ipGroup(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = ip.split("%")[0]!.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Grant times per address and per IP, kept on disk as salted hashes so that a restart does not reset them. */
export class Cooldowns {
  private salt = randomBytes(16).toString("hex");
  private until = new Map<string, number>();
  private readonly file: string;
  constructor(dir: string, private readonly seconds: number, private readonly now = () => Math.floor(Date.now() / 1000)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "cooldowns.json");
    if (existsSync(this.file)) {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
      this.salt = s.salt;
      this.until = new Map(s.until);
    }
  }
  private ids(address: string, ip: string): string[] {
    return [`a:${address.toLowerCase()}`, `i:${ipGroup(ip)}`].map((x) => createHash("sha256").update(this.salt + x).digest("hex"));
  }
  /** Reserves both slots and returns null, or returns the time at which the caller may try again. */
  reserve(address: string, ip: string): number | null {
    const now = this.now();
    for (const [k, t] of this.until) if (t <= now) this.until.delete(k);
    const ids = this.ids(address, ip);
    const blocked = Math.max(...ids.map((i) => this.until.get(i) ?? 0));
    if (blocked > now) return blocked;
    for (const i of ids) this.until.set(i, now + this.seconds);
    this.save();
    return null;
  }
  /** Gives the slots back when nothing was sent. */
  release(address: string, ip: string): void {
    for (const i of this.ids(address, ip)) this.until.delete(i);
    this.save();
  }
  private save(): void {
    const s: Saved = { salt: this.salt, until: [...this.until] };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(s), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}
