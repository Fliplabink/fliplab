import { isMain, onShutdown } from "@infer/indexer";
import { loadApiEnv } from "./env.js";
import { createApiService } from "./service.js";

export * from "./app.js";
export * from "./chain-reads.js";
export * from "./combined.js";
export * from "./env.js";
export * from "./openapi.js";
export * from "./routes.js";
export { createApiService, type ApiService } from "./service.js";
export { createViews, type Views } from "./views.js";

if (isMain(import.meta.url)) {
  const env = loadApiEnv();
  const service = await createApiService(env);
  await service.app.listen({ port: env.PORT, host: "0.0.0.0" });
  onShutdown(() => service.stop());
}
