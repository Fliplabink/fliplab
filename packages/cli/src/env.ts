import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { getChain, parseDeployment, type Deployment } from "@infer/config";
import type { Chain } from "viem";
import { z } from "zod";
import { CliError } from "./format.js";

const url = z.url({ protocol: /^https?$/ }).optional();
const schema = z.object({
  CHAIN_ID: z.coerce.number().int().positive().optional(),
  RPC_URL: url,
  RPC_FALLBACK_URL: url,
  /** JSON text or a path to deployments/<chainId>.json. */
  DEPLOYMENTS_JSON: z.string().optional(),
  GATEWAY_URL: url,
  API_URL: url,
  EVIDENCE_URL: url,
  FAUCET_URL: url,
  INFER_HOME: z.string().default(path.join(homedir(), ".infer")),
  INFER_KEYSTORE: z.string().optional(),
  INFER_KEYSTORE_PASSWORD: z.string().optional(),
});
export type Env = z.infer<typeof schema>;

export function loadEnv(raw: NodeJS.ProcessEnv): Env {
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "")));
  // Only variable names are printed: values may be secret.
  if (!parsed.success) throw new CliError(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data;
}
type UrlName = "GATEWAY_URL" | "API_URL" | "EVIDENCE_URL" | "FAUCET_URL";
export function needUrl(env: Env, name: UrlName): string {
  const v = env[name];
  if (!v) throw new CliError(`Set ${name} first`);
  return v;
}
/** Chain and contract addresses. Without DEPLOYMENTS_JSON, looks for deployments/<chainId>.json here and in parent folders. */
export function loadNetwork(env: Env, cwd = process.cwd()): { chain: Chain; deployment: Deployment; rpcUrls: string[] } {
  if (!env.CHAIN_ID) throw new CliError("Set CHAIN_ID first");
  const chain = getChain(env.CHAIN_ID);
  let text = env.DEPLOYMENTS_JSON?.trim();
  if (!text) {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      const file = path.join(dir, "deployments", `${chain.id}.json`);
      if (existsSync(file)) {
        text = file;
        break;
      }
      if (path.dirname(dir) === dir) throw new CliError(`No contract addresses for ${chain.name}. Set DEPLOYMENTS_JSON to deployments/${chain.id}.json`);
    }
  }
  const deployment = parseDeployment(text.startsWith("{") ? text : readFileSync(text, "utf8"));
  if (deployment.chainId !== chain.id) throw new CliError(`The deployment file is for chain ${deployment.chainId}, CHAIN_ID is ${chain.id}`);
  return { chain, deployment, rpcUrls: [env.RPC_URL, env.RPC_FALLBACK_URL].filter((u): u is string => !!u) };
}
