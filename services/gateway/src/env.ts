import { readFileSync } from "node:fs";
import { getChain, parseDeployment, ports } from "@infer/config";
import { z } from "zod";

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
const schema = z.object({
  CHAIN_ID: z.coerce.number().int(),
  RPC_URL: z.url(),
  RPC_FALLBACK_URL: z.url().optional(),
  START_BLOCK: z.coerce.bigint().optional(),
  /** JSON text or a path to deployments/<chainId>.json. */
  DEPLOYMENTS_JSON: z.string(),
  HOST: z.string().default("0.0.0.0"),
  PORT: int(ports.gateway, 0, 65535),
  CORS_ORIGIN: z.string().optional(),
  RATE_LIMIT_PER_MIN: int(120, 1),
  MAX_BODY_BYTES: int(4 * 1024 * 1024, 1024),
  UPSTREAM_TIMEOUT_MS: int(300_000, 1000),
  REFRESH_SECONDS: int(15, 1),
  TRUST_PROXY_HOPS: int(0, 0, 10),
  API_URL: z.url().optional(),
  GATEWAY_STATE_DIR: z.string().optional(),
  GATEWAY_SIGNER_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
});

export type Env = ReturnType<typeof loadEnv>;
export function loadEnv(raw: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "")));
  // Only variable names are printed: values may be secret.
  if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const e = parsed.data;
  const chain = getChain(e.CHAIN_ID);
  const text = e.DEPLOYMENTS_JSON.trim();
  const deployment = parseDeployment(text.startsWith("{") ? text : readFileSync(text, "utf8"));
  if (deployment.chainId !== chain.id) throw new Error(`Deployment file is for chain ${deployment.chainId}, CHAIN_ID is ${chain.id}`);
  return { ...e, chain, deployment, startBlock: e.START_BLOCK ?? BigInt(deployment.startBlock) };
}
