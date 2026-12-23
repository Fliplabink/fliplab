import { mkdir, open, readFile, readdir, rename } from "node:fs/promises";
import path from "node:path";
import { isHash, type Hex } from "@infer/protocol";
import type { ChannelRecord, ChannelStore } from "./store.js";

/** One JSON file per channel, owner-readable only, replaced atomically so a crash never leaves half a record. */
export class FileChannelStore implements ChannelStore {
  constructor(private readonly dir: string) {}
  private file(id: Hex): string {
    if (!isHash(id)) throw new Error("Channel id must be 32 bytes of hex");
    return path.join(this.dir, `${id.toLowerCase()}.json`);
  }
  async get(id: Hex): Promise<ChannelRecord | null> {
    try {
      return JSON.parse(await readFile(this.file(id), "utf8")) as ChannelRecord;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  async put(r: ChannelRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(r.channelId);
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const f = await open(tmp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(r, null, 2));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, target);
  }
  async list(): Promise<ChannelRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const ids = names.filter((n) => /^0x[0-9a-f]{64}\.json$/.test(n)).map((n) => n.slice(0, -5) as Hex);
    return (await Promise.all(ids.map((id) => this.get(id)))).filter((r): r is ChannelRecord => r !== null);
  }
}
