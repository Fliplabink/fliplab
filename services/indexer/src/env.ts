import { readFileSync } from "node:fs";
import { parseDeployment, type Deployment } from "@infer/config";
import { z } from "zod";

export const boolEnv = z.enum(["0", "1", "true", "false"]).transform((v) => v === "1" || v === "true");
const optionalUrl = z.preprocess((v) => (v === "" ? undefined : v), z.url().optional());

/** Variables shared by every service that reads the chain and the index. */
export const chainEnv = {
  DATABASE_URL: z.string().regex(/^(postgres(ql)?|pglite):\/\//, "must start with postgres:// or pglite://"),
  CHAIN_ID: z.coerce.number().int().positive(),
  RPC_URL: z.url(),
  RPC_FALLBACK_URL: optionalUrl,
  DEPLOYMENTS_JSON: z.string().min(2),
};

const schema = z.object({
  ...chainEnv,
  START_BLOCK: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().nonnegative().optional()),
  CONFIRM_DEPTH: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().nonnegative().optional()),
  POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(2000),
  MAX_BLOCK_RANGE: z.coerce.number().int().min(1).default(5000),
  PROBE_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
  EXPLORER_API_URL: optionalUrl,
  PORT: z.coerce.number().int().min(0).max(65535).default(4009),
});
export type IndexerEnv = z.infer<typeof schema>;

export function parseEnv<T extends z.ZodType>(s: T, env: NodeJS.ProcessEnv = process.env): z.infer<T> {
  const r = s.safeParse(env);
  // Names and rules only: never print the values, they can be secrets.
  if (!r.success) throw new Error(`Invalid environment:\n${r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  return r.data;
}
export const loadEnv = (env?: NodeJS.ProcessEnv): IndexerEnv => parseEnv(schema, env);

/** DEPLOYMENTS_JSON is a file path or the JSON itself. */
export function loadDeployment(value: string, chainId: number): Deployment {
  const d = parseDeployment(value.trimStart().startsWith("{") ? value : readFileSync(value, "utf8"));
  if (d.chainId !== chainId) throw new Error(`Deployment file is for chain ${d.chainId}, CHAIN_ID is ${chainId}`);
  return d;
}
