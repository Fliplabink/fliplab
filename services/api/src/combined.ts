import { ports } from "@infer/config";
import { createIndexerService, isMain, loadEnv, onShutdown, openIndexDb, type IndexerService } from "@infer/indexer";
import { createKeeperService, loadKeeperEnv, type KeeperService } from "@infer/keeper";
import { loadApiEnv } from "./env.js";
import { createApiService, type ApiService } from "./service.js";

/**
 * Indexer, api and (when KEEPER_PRIVATE_KEY is set) keeper in one process on one database handle. PGlite serves a
 * single process, so this is how the local demo runs without a Postgres server. Deployments run them separately.
 * Ports: INDEXER_PORT, API_PORT, KEEPER_PORT; the defaults are those of the separate services.
 */
export type Combined = { indexer: IndexerService; api: ApiService; keeper: KeeperService | null; stop(): Promise<void> };
export async function startCombined(source: NodeJS.ProcessEnv = process.env): Promise<Combined> {
  const withPort = (value: string | undefined, fallback: number) => ({ ...source, PORT: value || String(fallback) });
  const indexerEnv = loadEnv(withPort(source.INDEXER_PORT, ports.indexer));
  const apiEnv = loadApiEnv(withPort(source.API_PORT, ports.api));
  const keeperEnv = source.KEEPER_PRIVATE_KEY ? loadKeeperEnv(withPort(source.KEEPER_PORT, ports.keeper)) : null;

  const handle = await openIndexDb(indexerEnv.DATABASE_URL);
  const started: (() => Promise<void>)[] = [];
  const stop = async () => {
    for (const s of started.splice(0).reverse()) await s().catch(() => {});
    await handle.close();
  };
  try {
    const indexer = await createIndexerService(indexerEnv, { handle });
    started.push(() => indexer.stop());
    const api = await createApiService(apiEnv, { handle });
    started.push(() => api.stop());
    const keeper = keeperEnv ? await createKeeperService(keeperEnv, { handle }) : null;
    if (keeper) started.push(() => keeper.stop());
    await indexer.app.listen({ port: indexerEnv.PORT, host: "0.0.0.0" });
    await api.app.listen({ port: apiEnv.PORT, host: "0.0.0.0" });
    if (keeper && keeperEnv) await keeper.app.listen({ port: keeperEnv.PORT, host: "0.0.0.0" });
    indexer.start();
    keeper?.start();
    return { indexer, api, keeper, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

if (isMain(import.meta.url)) {
  const c = await startCombined();
  onShutdown(() => c.stop());
}
