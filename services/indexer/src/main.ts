import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(metaUrl: string): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(metaUrl); } catch { return false; }
}
/** Runs `stop` once on SIGINT or SIGTERM, then exits. */
export function onShutdown(stop: () => Promise<void>): void {
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => process.exit(1), 10_000).unref();
      stop().then(() => process.exit(0), () => process.exit(1));
    });
}
