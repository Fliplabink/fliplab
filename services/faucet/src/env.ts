import { readFileSync } from "node:fs";
import { getChain, params, parseDeployment, ports } from "@infer/config";
import { z } from "zod";

/** The faucet exists only on test chains. Every other chain, mainnet included, is refused at boot. */
export const FAUCET_CHAINS: readonly number[] = [31337, 46630, 35471, 35472];
export function assertFaucetChain(id: number): void {
  if (!FAUCET_CHAINS.includes(id)) throw new Error(`The faucet does not run on chain ${id}: it only serves test chains ${FAUCET_CHAINS.join(", ")}`);
}

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
const schema = z.object({
  CHAIN_ID: z.coerce.number().int(),
  RPC_URL: z.url(),
  RPC_FALLBACK_URL: z.url().optional(),
  /** JSON text or a path to deployments/<chainId>.json. */
  DEPLOYMENTS_JSON: z.string(),
  FAUCET_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex key"),
  /** Base units of the token (18 decimals). */
  FAUCET_AMOUNT: z.coerce.bigint().refine((v) => v > 0n, "must be greater than zero").default(params.faucet.amount),
  FAUCET_COOLDOWN_SECONDS: int(params.faucet.cooldown, 1),
  FAUCET_STATE_DIR: z.string().default("./faucet-data"),
  HOST: z.string().default("0.0.0.0"),
  PORT: int(ports.faucet, 0, 65535),
  CORS_ORIGIN: z.string().optional(),
  RATE_LIMIT_PER_MIN: int(30, 1),
  TRUST_PROXY_HOPS: int(0, 0, 10),
});
export type Env = ReturnType<typeof loadEnv>;
export function loadEnv(raw: NodeJS.ProcessEnv = process.env) {
  assertFaucetChain(Number(raw.CHAIN_ID));
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "")));
  // Only variable names are printed: values may be secret.
  if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const e = parsed.data;
  const chain = getChain(e.CHAIN_ID);
  const text = e.DEPLOYMENTS_JSON.trim();
  const deployment = parseDeployment(text.startsWith("{") ? text : readFileSync(text, "utf8"));
  if (deployment.chainId !== chain.id) throw new Error(`Deployment file is for chain ${deployment.chainId}, CHAIN_ID is ${chain.id}`);
  return { ...e, chain, deployment };
}
