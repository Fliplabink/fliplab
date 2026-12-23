import { readFileSync } from "node:fs";
import { getChain, params, parseDeployment, ports } from "@infer/config";
import { z } from "zod";

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
const schema = z
  .object({
    CHAIN_ID: z.coerce.number().int(),
    RPC_URL: z.url(),
    RPC_FALLBACK_URL: z.url().optional(),
    START_BLOCK: z.coerce.bigint().optional(),
    /** JSON text or a path to deployments/<chainId>.json. */
    DEPLOYMENTS_JSON: z.string(),
    HOST: z.string().default("0.0.0.0"),
    PORT: int(ports.evidence, 0, 65535),
    /** Objects live here, or only unfinished uploads when a bucket is configured. */
    EVIDENCE_DIR: z.string().default("./evidence-data"),
    /** https://<endpoint>/<bucket> of an S3-compatible service. */
    EVIDENCE_BUCKET_URL: z.url().optional(),
    EVIDENCE_BUCKET_KEY: z.string().optional(),
    EVIDENCE_BUCKET_SECRET: z.string().optional(),
    EVIDENCE_BUCKET_REGION: z.string().default("auto"),
    EVIDENCE_MAX_BYTES: int(params.evidence.maxBytes, 1),
    RETENTION_INTERVAL_MINUTES: int(60, 1),
    RATE_LIMIT_PER_MIN: int(300, 1),
    TRUST_PROXY_HOPS: int(0, 0, 10),
  })
  .refine((e) => !e.EVIDENCE_BUCKET_URL || (e.EVIDENCE_BUCKET_KEY && e.EVIDENCE_BUCKET_SECRET), { message: "needs EVIDENCE_BUCKET_KEY and EVIDENCE_BUCKET_SECRET", path: ["EVIDENCE_BUCKET_URL"] });

export type Env = ReturnType<typeof loadEnv>;
export function loadEnv(raw: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const e = parsed.data;
  const chain = getChain(e.CHAIN_ID);
  const text = e.DEPLOYMENTS_JSON.trim();
  const deployment = parseDeployment(text.startsWith("{") ? text : readFileSync(text, "utf8"));
  if (deployment.chainId !== chain.id) throw new Error(`Deployment file is for chain ${deployment.chainId}, CHAIN_ID is ${chain.id}`);
  return { ...e, chain, deployment, startBlock: e.START_BLOCK ?? BigInt(deployment.startBlock) };
}
