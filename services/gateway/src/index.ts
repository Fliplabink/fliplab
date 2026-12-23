import { localIds } from "@infer/config";
import { pathToFileURL } from "node:url";
import { buildApp, ChainReader, loadEnv, makeClient } from "./app.js";

export async function main(): Promise<void> {
  const env = loadEnv();
  const client = makeClient(env.chain, env.RPC_URL, env.RPC_FALLBACK_URL);
  const actual = await client.getChainId();
  if (actual !== env.chain.id) throw new Error(`RPC is on chain ${actual}, CHAIN_ID is ${env.chain.id}`);
  const app = await buildApp({ env, chain: new ChainReader(client, env), logger: true });
  if (!env.TRUST_PROXY_HOPS && !localIds.includes(env.chain.id)) app.log.warn("TRUST_PROXY_HOPS is 0: behind a proxy every caller shares one rate limit");
  for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => void app.close().then(() => process.exit(0)));
  await app.listen({ host: env.HOST, port: env.PORT });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : "Failed to start");
    process.exit(1);
  });
