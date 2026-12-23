import { chainEnv, parseEnv } from "@infer/indexer";
import { z } from "zod";

const url = z.preprocess((v) => (v === "" ? undefined : v), z.url().optional());
/** Services shown on /v1/status. A service without a URL here is not listed. */
export const statusServices = ["gateway", "evidence", "indexer", "keeper", "auditor", "marketplace", "mcp", "faucet"] as const;

const schema = z.object({
  ...chainEnv,
  PORT: z.coerce.number().int().min(0).max(65535).default(4002),
  /** Comma-separated list of allowed web origins, or * for any. */
  CORS_ORIGIN: z.string().default(""),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(600),
  /** Number of proxies in front of this service. Only that many entries of X-Forwarded-For are believed, from the right. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  GATEWAY_URL: url, EVIDENCE_URL: url, INDEXER_URL: url, KEEPER_URL: url, AUDITOR_URL: url, MARKETPLACE_URL: url, MCP_URL: url, FAUCET_URL: url,
});
export type ApiEnv = z.infer<typeof schema>;
export const loadApiEnv = (env?: NodeJS.ProcessEnv): ApiEnv => parseEnv(schema, env);
export const corsOrigins = (v: string): true | string[] => (v.trim() === "*" ? true : v.split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean));
export function serviceUrls(env: ApiEnv): { name: string; url: string }[] {
  return statusServices.flatMap((name) => {
    const u = env[`${name.toUpperCase() as Uppercase<typeof name>}_URL`];
    return u ? [{ name, url: u }] : [];
  });
}
