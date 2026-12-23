import { isMain, onShutdown } from "@infer/indexer";
import { loadMarketEnv } from "./env.js";
import { createMarketService } from "./service.js";

export * from "./app.js";
export * from "./bodies.js";
export * from "./chain.js";
export * from "./env.js";
export * from "./service.js";
export * from "./store.js";

if (isMain(import.meta.url)) {
  const env = loadMarketEnv();
  const service = await createMarketService(env);
  await service.app.listen({ port: env.PORT, host: "0.0.0.0" });
  onShutdown(() => service.stop());
}
