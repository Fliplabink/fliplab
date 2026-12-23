import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hex } from "@infer/protocol";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** Marks channels a running process uses, so a second process does not close or spend from them. */
export class ChannelLocks {
  constructor(private readonly dir: string) {}
  private file(id: Hex): string { return path.join(this.dir, `${id.toLowerCase()}.lock`); }
  /** Process id of a live holder, or null. */
  holder(id: Hex): number | null {
    try {
      const pid = Number(readFileSync(this.file(id), "utf8"));
      return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
    } catch {
      return null;
    }
  }
  take(id: Hex): boolean {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 2; i++) {
      try {
        writeFileSync(this.file(id), String(process.pid), { flag: "wx", mode: 0o600 });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = this.holder(id);
        if (pid !== null) return pid === process.pid;
        rmSync(this.file(id), { force: true });
      }
    }
    return false;
  }
  release(id: Hex): void { rmSync(this.file(id), { force: true }); }
}
