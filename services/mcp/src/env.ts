import { fileURLToPath } from "node:url";
import { ports } from "@infer/config";
import { z } from "zod";

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
const schema = z.object({
  API_URL: z.url(),
  /** Public site address, used for links in documentation results. */
  SITE_URL: z.url().optional(),
  DOCS_DIR: z.string().default(fileURLToPath(new URL("../../../apps/web/src/content/docs", import.meta.url))),
  HOST: z.string().default("0.0.0.0"),
  PORT: int(ports.mcp, 0, 65535),
  RATE_LIMIT_PER_MIN: int(120, 1),
  TRUST_PROXY_HOPS: int(0, 0, 10),
});
export type Env = z.infer<typeof schema>;
export function loadEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data;
}
