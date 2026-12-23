import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const hex = (n: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${n}}$`)) as unknown as z.ZodType<`0x${string}`>;
/**
 * What the demo stack writes to demo/.state/env.json. Keys are local-chain keys only.
 * `funder` needs tokens and ETH: every test pays fresh wallets from it. `miners` are the demo miners by role.
 * Services that are not running are left out, and the tests that need them are skipped with that reason.
 */
const schema = z.object({
  webUrl: z.url(), rpcUrl: z.url(), awayRpcUrl: z.url().optional(), apiUrl: z.url(), gatewayUrl: z.url(),
  evidenceUrl: z.url().optional(), marketplaceUrl: z.url().optional(), auditorUrl: z.url().optional(), faucetUrl: z.url().optional(),
  deployment: z.looseObject({ chainId: z.union([z.literal(31337), z.literal(35472)]), contracts: z.record(z.string(), hex(40)), bridge: z.object({ token: hex(40), vault: hex(40), gate: hex(40) }).loose().optional() }),
  funder: z.object({ address: hex(40), privateKey: hex(64) }),
  miners: z.object({ honest: hex(40), cheater: hex(40).optional() }),
  /** The key that sends due transactions. Left out when no keeper runs. */
  keeper: hex(40).optional(),
});
export type DemoEnv = z.infer<typeof schema>;

const root = path.resolve(__dirname, "../../..");
const file = process.env.E2E_ENV ?? path.join(root, "demo/.state/env.json");
export const envFile = file;
export const demo: DemoEnv = (() => {
  if (!existsSync(file)) throw new Error(`No demo stack found: ${file} does not exist. Start the demo first (pnpm demo) or set E2E_ENV.`);
  const r = schema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!r.success) throw new Error(`${file} is not usable: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return r.data;
})();
