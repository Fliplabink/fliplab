#!/usr/bin/env node
/**
 * Local demo stack: a new anvil chain with every contract, all services, two demo miners and the web app.
 * Usage: pnpm demo [--l1] [--no-web] [--fresh] [--port name=number ...]. See demo/README.md.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startNetwork } from "./chain.mjs";
import { identity, portIsFree, Processes } from "../scripts/server/processes.mjs";
import { getJson, healthy, ready, sources, startServices } from "../scripts/server/services.mjs";
import { demoMiners } from "./miners.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const state = path.join(root, "demo/.state");
const data = path.join(state, "data");
const envFile = path.join(state, "env.json");
const cache = path.join(state, "cache");
const webDist = ".next-demo";

const { values: flags } = parseArgs({ options: { "no-web": { type: "boolean" }, fresh: { type: "boolean" }, l1: { type: "boolean" }, port: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } } });
if (flags.help) {
  console.log(readFileSync(path.join(root, "demo/README.md"), "utf8"));
  process.exit(0);
}
/** With --l1 everything runs on our own chain: four validators, the bridge, and coins that came through the swap. */
const chainId = flags.l1 ? "35472" : "31337";
const deploymentFile = path.join(root, `deployments/${chainId}.json`);
const say = (text) => console.log(`[demo] ${text}`);
const started = Date.now();
const took = () => `${Math.round((Date.now() - started) / 1000)}s`;

let ending;
const processes = new Processes(state, (e) => void end(e));
/** Every way out goes through here: signals, a service that stops, a failed step. */
function end(error) {
  ending ??= (async () => {
    if (error) console.error(`[demo] ${error.message}`);
    if (processes.owner) {
      say("Stopping");
      rmSync(envFile, { force: true });
      await processes.stop();
    }
    process.exit(error ? 1 : 0);
  })();
  return ending;
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => void end());

const sha = (...parts) => createHash("sha256").update(parts.join("\0")).digest("hex");
/** Hash of names and contents below the given paths, without build output. */
function hashOf(...paths) {
  const h = createHash("sha256");
  const skip = /^(node_modules|dist|e2e|test|test-results|playwright-report|__pycache__|\.next.*|\.turbo|.*\.tsbuildinfo|.*\.egg-info)$/;
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (skip.test(e.name)) continue;
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) h.update(`${path.relative(root, full)}\0`).update(readFileSync(full));
    }
  };
  for (const p of paths) walk(path.join(root, p));
  return h.digest("hex");
}
const stamp = (name) => path.join(cache, name);
const isStamped = (name, key) => existsSync(stamp(name)) && readFileSync(stamp(name), "utf8") === key;

const recentPython = (cmd) => {
  try {
    return execFileSync(cmd, ["-c", "import sys; print(sys.version_info >= (3, 11))"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "True";
  } catch {
    return false;
  }
};
/** INFER_PYTHON when it is set, else a virtual environment in demo/.state that is made on the first run. */
async function python() {
  const given = process.env.INFER_PYTHON;
  if (given) {
    if (!recentPython(given)) throw new Error("INFER_PYTHON does not run Python 3.11 or newer");
    return given;
  }
  const venv = path.join(state, "venv");
  const bin = path.join(venv, "bin/python");
  const key = sha(...sources.map((s) => readFileSync(path.join(root, s, "pyproject.toml"), "utf8")));
  if (existsSync(bin) && isStamped("python", key)) return bin;
  const base = ["python3", "python3.13", "python3.12", "python3.11"].find(recentPython);
  if (!base) throw new Error("Python 3.11 or newer was not found. Install it or set INFER_PYTHON.");
  say("Making a Python environment for the miners and the auditor");
  rmSync(venv, { recursive: true, force: true });
  await processes.run("python-env", base, ["-m", "venv", venv], { cwd: root });
  await processes.run("python-env", bin, ["-m", "pip", "install", "--disable-pip-version-check", "--quiet", ...sources.flatMap((s) => ["-e", path.join(root, s)])], { cwd: root });
  writeFileSync(stamp("python"), key);
  return bin;
}

function readPorts(defaults) {
  const ports = { ...defaults };
  const { postgres: _unused, ...used } = defaults; // the demo keeps its index in PGlite
  const set = (name, value, from) => {
    const n = Number(value);
    if (!(name in used)) throw new Error(`${from}: unknown port name "${name}". Known: ${Object.keys(used).join(", ")}`);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${from}: "${value}" is not a port number`);
    ports[name] = n;
  };
  for (const name of Object.keys(used)) {
    const key = `DEMO_PORT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
    if (process.env[key]) set(name, process.env[key], key);
  }
  for (const p of flags.port ?? []) {
    const [name, value] = p.split("=");
    set(name, value, "--port");
  }
  return Object.fromEntries(Object.keys(used).map((n) => [n, ports[n]]));
}

async function main() {
  mkdirSync(state, { recursive: true });
  await processes.takeOver();
  rmSync(envFile, { force: true });
  if (flags.fresh) for (const d of ["cache", "venv"]) rmSync(path.join(state, d), { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true }); // it describes the chain of the last run, which is gone
  for (const d of [data, cache]) mkdirSync(d, { recursive: true });

  for (const tool of ["anvil", "forge"]) {
    try {
      execFileSync(tool, ["--version"], { stdio: "ignore" });
    } catch {
      throw new Error(`${tool} was not found. Install Foundry first.`);
    }
  }
  say("Building packages and services (only what changed)");
  await processes.run("build", "pnpm", ["exec", "turbo", "run", "build", "--filter=!@infer/web", "--filter=!@infer/contracts", ...(flags.fresh ? ["--force"] : [])], { cwd: root, env: { TURBO_TELEMETRY_DISABLED: "1" } });

  // Built by the step above, so these are loaded only now.
  const { params, ports: defaults } = await import("@infer/config");
  const { abis } = await import("@infer/protocol");
  const { createPublicClient, createWalletClient, http, toHex } = await import("viem");
  const { mnemonicToAccount } = await import("viem/accounts");
  const { getChain } = await import("@infer/config");
  const chainOfDemo = getChain(Number(chainId));

  const ports = readPorts(defaults);
  for (const [name, port] of Object.entries(ports)) {
    if (name === "web" && flags["no-web"]) continue;
    if (!(await portIsFree(port))) throw new Error(`Port ${port} (${name}) is in use. Free it, or pass --port ${name}=<number>.`);
  }
  const url = Object.fromEntries(Object.entries(ports).map(([n, p]) => [n, `http://127.0.0.1:${p}`]));
  const py = await python();

  // anvil's own test accounts: the phrase is public, and the accounts are worthless anywhere but on this local chain.
  const account = (addressIndex) => {
    const a = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex });
    return { address: a.address, key: toHex(a.getHdKey().privateKey), account: a };
  };
  const [deployer, minerA, minerB, auditor, rewardSigner, keeper, faucet, multisig, guardian, funder] = Array.from({ length: 10 }, (_, i) => account(i));

  const E18 = 10n ** 18n;
  // Amounts follow params.ts. The browser tests stake and bond from wallets that `funder` pays.
  const { minMinerStake } = params.miner;
  const minerFunds = 2n * minMinerStake + 10_000n * E18;
  const funds = [[minerA, minerFunds], [minerB, minerFunds], [faucet, 1_000n * params.faucet.amount], [funder, 100n * (minMinerStake + params.dispute.challengeBond) + 1_000_000n * E18]];
  let client;
  if (flags.l1) {
    const gas = [deployer, auditor, rewardSigner, keeper, multisig, guardian].map((a) => [a, 100n * E18]);
    const network = await startNetwork(processes, {
      log: (t) => say(t), fund: [...funds, ...gas].map(([a, n]) => [a.address, n / E18]),
      roles: { multisig: multisig.address, guardian: guardian.address, verifier: auditor.address, rewardSigner: rewardSigner.address },
    });
    url.anvil = network.rpc;
    url.away = network.awayRpc;
    client = createPublicClient({ chain: chainOfDemo, transport: http(url.anvil), pollingInterval: 200 });
    writeFileSync(deploymentFile, JSON.stringify(network.deployment, null, 2));
  } else client = await deployToAnvil({ url, ports, funds, deployer, multisig, guardian, auditor, rewardSigner, chainOfDemo });
  const deploymentText = readFileSync(deploymentFile, "utf8");
  const deployment = JSON.parse(deploymentText);
  // Services read this copy, so a later deployment to the shared file does not reach a running demo.
  const ownDeployment = path.join(data, "deployment.json");
  writeFileSync(ownDeployment, deploymentText);

  say("Starting the services and two demo miners");
  const options = {
    py, data, chainId, ports, url, deployment: ownDeployment,
    keys: { keeper: keeper.key, rewardSigner: rewardSigner.key, faucet: faucet.key, auditor: auditor.key, minerA: minerA.key, minerB: minerB.key },
    env: {
      all: { CORS_ORIGIN: `${url.web},http://localhost:${ports.web}`, RATE_LIMIT_PER_MIN: "100000" }, api: { POLL_INTERVAL_MS: "1000", PROBE_INTERVAL_MS: "10000" }, marketplace: { POSTS_PER_MIN: "1000", SOCKETS_PER_IP: "100" },
      faucet: { FAUCET_COOLDOWN_SECONDS: "60" }, auditor: { AUDIT_RATE_BPS: "10000", AUDIT_EPOCH_MODE: "immediate" },
    },
  };
  await startServices(processes, { ...options, miners: demoMiners(processes, options) });

  const web = flags["no-web"] ? Promise.resolve() : startWeb(url, ports, deploymentText);
  web.catch(() => {}); // reported below, after the services
  for (const name of ["api", "indexer", "keeper", "marketplace", "mcp", "faucet", "minerA", "minerB", "auditor"]) await healthy(name, url[name]);
  await ready("The miner list", async () => {
    const { items } = await getJson(`${url.gateway}/v1/miners`);
    const live = [minerA, minerB].filter((m) => items.some((i) => i.address.toLowerCase() === m.address.toLowerCase() && i.models.length > 0));
    return live.length === 2 || `${live.length} of 2 demo miners are listed`;
  });
  say(`Services are up after ${took()}`);
  await web;

  writeFileSync(envFile, JSON.stringify({
    webUrl: url.web, rpcUrl: url.anvil, awayRpcUrl: url.away, apiUrl: url.api, gatewayUrl: url.gateway, evidenceUrl: url.evidence, marketplaceUrl: url.marketplace, auditorUrl: url.auditor, faucetUrl: url.faucet, mcpUrl: url.mcp, keeperUrl: url.keeper,
    deployment, funder: { address: funder.address, privateKey: funder.key }, miners: { honest: minerA.address, cheater: minerB.address }, keeper: keeper.address,
  }, null, 2), { mode: 0o600 });

  say(`Ready after ${took()}\n
  ${flags["no-web"] ? "Web app      not started (--no-web)" : `Web app      ${url.web}`}
  Gateway      ${url.gateway}/v1/models
  API          ${url.api}/v1/openapi.json
  MCP          ${url.mcp}/mcp
  Chain        ${url.anvil}  (chain id ${chainId}${flags.l1 ? ", our own, four validators" : ""})
  Demo miners  ${minerA.address}  honest
               ${minerB.address}  serves another model than it claims, and is caught by the auditor

  Not real GPU providers: both run tiny CPU models. In the web app choose "Demo wallet", then get test tokens on /faucet.
  Logs: demo/.state/logs   Addresses and test keys: demo/.state/env.json   Stop: Ctrl+C
`);
}

/** The quick way: a new anvil chain with a token of its own. Its clock can be moved, which the longer tests need. */
async function deployToAnvil({ url, ports, funds, deployer, multisig, guardian, auditor, rewardSigner, chainOfDemo }) {
  const { params } = await import("@infer/config");
  const { abis } = await import("@infer/protocol");
  const { createPublicClient, createWalletClient, http } = await import("viem");
  say("Starting the chain and deploying the contracts");
  processes.service("anvil", "anvil", ["--port", String(ports.anvil), "--chain-id", chainId, "--silent"], { cwd: data });
  const client = createPublicClient({ chain: chainOfDemo, transport: http(url.anvil), pollingInterval: 200 });
  await ready("anvil", async () => (await client.getChainId()) === Number(chainId), 30);
  const brand = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", 'import { brand } from "./apps/web/src/config/brand.ts"; console.log(JSON.stringify(brand.token))'], { cwd: root, encoding: "utf8" }));
  await processes.run("deploy", "forge", ["script", "script/Deploy.s.sol", "--rpc-url", url.anvil, "--broadcast", "--slow", "--private-key", deployer.key, "--sender", deployer.address], {
    cwd: path.join(root, "packages/contracts"),
    env: {
      TOKEN_NAME: brand.name, TOKEN_SYMBOL: brand.symbol, TOKEN_ADDRESS: undefined, ALLOCATION_RECIPIENTS: undefined, ALLOCATION_AMOUNTS: undefined, DEAL_TOKENS: undefined, REWARD_START: undefined,
      GOV_MULTISIG: multisig.address, GUARDIAN: guardian.address, OPERATOR_VERIFIER: auditor.address, REWARD_SIGNER: rewardSigner.address,
      RESERVE_FUNDING: String(10n * params.reward.dailyRelease0),
    },
  });
  const deployment = JSON.parse(readFileSync(deploymentFile, "utf8"));
  const wallet = createWalletClient({ account: deployer.account, chain: chainOfDemo, transport: http(url.anvil) });
  for (const [to, amount] of funds) {
    const hash = await wallet.writeContract({ address: deployment.contracts.InferenceToken, abi: abis.InferenceToken, functionName: "transfer", args: [to.address, amount] });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("Funding a demo account failed");
  }

  // Until here every transaction got its own block at once. From now on a block comes every second, as time does.
  await client.request({ method: "evm_setIntervalMining", params: [1] });
  return client;
}

/** Contract addresses and service URLs are part of the build, so a new deployment needs a new one. */
async function startWeb(url, ports, deploymentText) {
  const env = {
    NEXT_DIST_DIR: webDist, NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_DEMO: "1", NEXT_PUBLIC_CHAIN_ID: chainId, NEXT_PUBLIC_SITE_URL: url.web, NEXT_PUBLIC_STAGE: undefined,
    NEXT_PUBLIC_RPC_PRIMARY: url.anvil, NEXT_PUBLIC_RPC_SECONDARY: undefined, NEXT_PUBLIC_TOKEN_RPC: url.away, NEXT_PUBLIC_VAULT_ADDRESS: undefined, NEXT_PUBLIC_TOKEN_ADDRESS: undefined, NEXT_PUBLIC_API_URL: url.api, NEXT_PUBLIC_GATEWAY_URL: url.gateway, NEXT_PUBLIC_EVIDENCE_URL: url.evidence,
    NEXT_PUBLIC_MARKETPLACE_URL: url.marketplace, NEXT_PUBLIC_FAUCET_URL: url.faucet, NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: undefined,
  };
  const cwd = path.join(root, "apps/web");
  const next = path.join(cwd, "node_modules/next/dist/bin/next");
  const key = sha(hashOf("apps/web", "packages/config", "packages/protocol/src", "packages/sdk/src"), deploymentText, JSON.stringify(env));
  if (!isStamped("web", key) || !existsSync(path.join(cwd, webDist, "BUILD_ID"))) {
    say("Building the web app");
    rmSync(stamp("web"), { force: true });
    if (flags.fresh) rmSync(path.join(cwd, webDist), { recursive: true, force: true });
    await processes.run("web-build", process.execPath, [next, "build"], { cwd, env });
    // The build reads the shared file, which another local deployment may have replaced in the meantime.
    if (readFileSync(deploymentFile, "utf8") !== deploymentText) throw new Error(`${deploymentFile} was changed by something else while the web app was built. Start the demo again.`);
    writeFileSync(stamp("web"), key);
  }
  processes.service("web", process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(ports.web)], { cwd, env });
  await ready("The web app", async () => (await fetch(url.web, { signal: AbortSignal.timeout(20_000) })).ok || "an error page");
}

if (!identity(process.pid)) {
  console.error("[demo] The `ps` command is needed to keep track of the demo's processes.");
  process.exit(1);
}
main().catch((e) => end(e));
