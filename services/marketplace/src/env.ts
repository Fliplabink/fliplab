import { chainEnv, parseEnv } from "@infer/indexer";
import type { Hex } from "@infer/protocol";
import { z } from "zod";

const { DATABASE_URL, CHAIN_ID, RPC_URL, RPC_FALLBACK_URL, DEPLOYMENTS_JSON } = chainEnv;
const schema = z.object({
  DATABASE_URL, CHAIN_ID, RPC_URL, RPC_FALLBACK_URL, DEPLOYMENTS_JSON,
  PORT: z.coerce.number().int().min(0).max(65535).default(4004),
  /** Comma-separated list of allowed web origins, or * for any. */
  CORS_ORIGIN: z.string().default(""),
  /** Comma-separated addresses that may sign moderation actions. Addresses only, never keys. */
  MARKETPLACE_MODERATOR_KEYS: z.string().default("").transform((v, ctx) => {
    const list = v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (list.some((x) => !/^0x[0-9a-f]{40}$/.test(x))) { ctx.addIssue({ code: "custom", message: "must be a list of addresses" }); return z.NEVER; }
    return list as Hex[];
  }),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),
  /** Signed posts per IP and per author each minute. */
  POSTS_PER_MIN: z.coerce.number().int().positive().default(30),
  SOCKETS_PER_IP: z.coerce.number().int().positive().default(20),
  /** Number of proxies in front of this service. Only that many entries of X-Forwarded-For are believed, from the right. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
});
export type MarketEnv = z.infer<typeof schema>;
export const loadMarketEnv = (env?: NodeJS.ProcessEnv): MarketEnv => parseEnv(schema, env);
export const corsOrigins = (v: string): true | string[] => (v.trim() === "*" ? true : v.split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean));
