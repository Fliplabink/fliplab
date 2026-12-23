import { pathToFileURL } from "node:url";
import { buildApp, DocIndex, loadEnv } from "./app.js";

export async function main(): Promise<void> {
  const env = loadEnv();
  const docs = await DocIndex.load(env.DOCS_DIR);
  const app = await buildApp({ env, docs, logger: true });
  app.log.info({ sections: docs.sections.length }, "documentation index built");
  if (!env.TRUST_PROXY_HOPS) app.log.warn("TRUST_PROXY_HOPS is 0: behind a proxy every caller shares one rate limit");
  for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => void app.close().then(() => process.exit(0)));
  await app.listen({ host: env.HOST, port: env.PORT });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : "Failed to start");
    process.exit(1);
  });
