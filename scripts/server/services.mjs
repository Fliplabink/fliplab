/** Every service of the marketplace, for the local demo (start.mjs) and for hosting them together. */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Python packages of the miners and the auditor. */
export const sources = ["packages/sdk-py", "miner/miner-node", "services/auditor"];

export async function ready(what, check, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  let last = "no answer";
  for (;;) {
    try {
      const r = await check();
      if (r === true) return;
      last = r;
    } catch (e) {
      last = e.cause?.code ?? e.message;
    }
    if (Date.now() > deadline) throw new Error(`${what} is not ready after ${seconds}s: ${last}`);
    await sleep(300);
  }
}
export const getJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
export const healthy = (name, url, seconds) => ready(name, async () => ((await getJson(`${url}/health`)).ok === true ? true : "not healthy yet"), seconds);

/**
 * `url` has the addresses the services use among themselves, `publicUrl` those that go on the chain for others to call.
 * `env.all` is given to every service, `env.<name>` to one. Without `keys.faucet` there is no faucet. `miners` may start miners of its own before the auditor.
 * `docs` is a folder with the filled-in documentation; it is written here when it is not given.
 */
export async function startServices(processes, { py, data, chainId, ports, url, publicUrl = url, deployment, keys, env, docs, miners }) {
  const chain = { CHAIN_ID: chainId, RPC_URL: url.anvil, RPC_FALLBACK_URL: undefined, START_BLOCK: undefined, DEPLOYMENTS_JSON: deployment, HOST: "127.0.0.1", ...env.all };
  const dir = (name) => {
    const d = path.join(data, name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  if (!docs) {
    docs = dir("docs");
    await processes.run("docs", "pnpm", ["--filter", "@infer/web", "docs:text", docs], { cwd: root });
  }

  const node = (name, entry, extra) => processes.service(name, process.execPath, [path.join(root, "services", entry)], { cwd: dir(name), env: { ...chain, ...extra, ...env[name] } });
  node("evidence", "evidence/dist/index.js", { PORT: ports.evidence, EVIDENCE_DIR: dir("evidence-objects"), EVIDENCE_BUCKET_URL: undefined });
  node("api", "api/dist/combined.js", {
    DATABASE_URL: `pglite://${path.join(data, "index-db")}`, API_PORT: ports.api, INDEXER_PORT: ports.indexer, KEEPER_PORT: ports.keeper,
    KEEPER_PRIVATE_KEY: keys.keeper, REWARD_SIGNER_KEY: keys.rewardSigner, KEEPER_PUBLIC_URL: publicUrl.keeper,
    GATEWAY_URL: url.gateway, EVIDENCE_URL: url.evidence, INDEXER_URL: url.indexer, KEEPER_URL: url.keeper, AUDITOR_URL: url.auditor, MARKETPLACE_URL: url.marketplace, MCP_URL: url.mcp, FAUCET_URL: keys.faucet && url.faucet,
  });
  node("gateway", "gateway/dist/index.js", { PORT: ports.gateway, API_URL: url.api, REFRESH_SECONDS: "3", GATEWAY_STATE_DIR: dir("gateway-state"), GATEWAY_SIGNER_KEY: undefined });
  node("marketplace", "marketplace/dist/index.js", { PORT: ports.marketplace, DATABASE_URL: `pglite://${path.join(data, "market-db")}` });
  node("mcp", "mcp/dist/index.js", { PORT: ports.mcp, API_URL: url.api, SITE_URL: publicUrl.web, DOCS_DIR: docs });
  if (keys.faucet) node("faucet", "faucet/dist/index.js", { PORT: ports.faucet, FAUCET_KEY: keys.faucet, FAUCET_STATE_DIR: dir("faucet-state") });

  const pythonEnv = { ...chain, PYTHONPATH: sources.map((s) => path.join(root, s, "src")).join(path.delimiter), PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", EVIDENCE_URL: url.evidence, POLL_SECONDS: "1" };
  await Promise.all([healthy("evidence", url.evidence, 180), healthy("gateway", url.gateway, 180)]);
  miners?.({ dir, pythonEnv });
  processes.service("auditor", py, ["-m", "infer_auditor", "run"], { cwd: dir("auditor"), env: { ...pythonEnv, PORT: ports.auditor, AUDITOR_KEY: keys.auditor, DATA_DIR: dir("auditor"), ...env.auditor } });
}
