import { inArray } from "drizzle-orm";
import type { Hex } from "viem";
import { z } from "zod";
import type { Database } from "./db.js";
import { errText, silentLogger, type Logger } from "./log.js";
import * as t from "./schema.js";

const txSchema = z.object({
  result: z.array(z.object({ from: z.string(), to: z.string().nullable().optional(), value: z.string(), timeStamp: z.string(), isError: z.string().optional() })).nullable(),
});

/**
 * Plain ETH transfers emit no logs, so the first gas funder needs an Etherscan-style explorer API
 * (Blockscout serves one at /api). Without EXPLORER_API_URL this check does not run, and epoch files say so.
 */
export async function lookupGasFunders(db: Database, explorerApi: string, accounts: readonly Hex[], log: Logger = silentLogger): Promise<void> {
  if (accounts.length === 0) return;
  const known = new Set((await db.select({ a: t.gasFunders.account }).from(t.gasFunders).where(inArray(t.gasFunders.account, [...accounts]))).map((r) => r.a));
  for (const account of accounts) {
    if (known.has(account)) continue;
    try {
      const first = [];
      for (const action of ["txlist", "txlistinternal"]) {
        const u = new URL(explorerApi);
        for (const [k, v] of Object.entries({ module: "account", action, address: account, sort: "asc", page: "1", offset: "50" })) u.searchParams.set(k, v);
        const res = await fetch(u, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`Explorer answered HTTP ${res.status}`);
        const list = txSchema.parse(await res.json()).result ?? [];
        const hit = list.find((x) => x.to?.toLowerCase() === account && x.isError !== "1" && BigInt(x.value) > 0n);
        if (hit) first.push(hit);
      }
      first.sort((a, b) => Number(a.timeStamp) - Number(b.timeStamp));
      // An account with no incoming ETH yet is looked up again next time.
      if (first[0])
        await db.insert(t.gasFunders).values({ account, funder: first[0].from.toLowerCase() as Hex, checkedAt: Math.floor(Date.now() / 1000) }).onConflictDoNothing();
    } catch (e) {
      log.warn("gas funder lookup failed", { account, error: e instanceof z.ZodError ? "Unexpected explorer answer" : errText(e) });
    }
  }
}
