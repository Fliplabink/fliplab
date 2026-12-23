import { isMain, onShutdown } from "@infer/indexer";
import { loadKeeperEnv } from "./env.js";
import { createKeeperService } from "./service.js";

export * from "./actions.js";
export * from "./env.js";
export * from "./epoch.js";
export * from "./epoch-input.js";
export * from "./epochs.js";
export * from "./executor.js";
export { createKeeperService, type KeeperService } from "./service.js";

if (isMain(import.meta.url)) {
  const env = loadKeeperEnv();
  const service = await createKeeperService(env);
  await service.app.listen({ port: env.PORT, host: "0.0.0.0" });
  service.start();
  onShutdown(() => service.stop());
}
