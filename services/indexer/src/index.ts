import { loadEnv } from "./env.js";
import { isMain, onShutdown } from "./main.js";
import { createIndexerService } from "./service.js";

export * from "./chain.js";
export * from "./db.js";
export * from "./decode.js";
export * from "./env.js";
export * from "./epoch-document.js";
export * from "./gas-funders.js";
export * from "./indexer.js";
export * from "./log.js";
export * from "./main.js";
export * from "./probe.js";
export * from "./project.js";
export * from "./proof-status.js";
export * from "./safe-fetch.js";
export * from "./service.js";
export * as schema from "./schema.js";

if (isMain(import.meta.url)) {
  const env = loadEnv();
  const service = await createIndexerService(env);
  await service.app.listen({ port: env.PORT, host: "0.0.0.0" });
  service.start();
  onShutdown(() => service.stop());
}
