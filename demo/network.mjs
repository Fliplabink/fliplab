/**
 * Makes a network of four validators the way the real one will be made, and starts its programs: a stand-in for Robinhood
 * Chain with the token and the swap vault, locks, the opening, the first block made from them, nodes and bridge programs.
 * Used by the local demo (chain.mjs) and by the public test network.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sleep } from "../scripts/server/processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// A fresh clone has no build output yet.
if (!existsSync(path.join(root, "packages/config/dist/index.js"))) execFileSync("pnpm", ["--filter", "@infer/config", "build"], { cwd: root, stdio: "ignore" });
const { tokensPerCoin } = await import("@infer/config");
export const contractsDir = path.join(root, "packages/contracts");
/** The signature algorithm of accounts on our chain, the one Ethereum wallets use. */
const CURVE = "eth_secp256k1";
export const N = 4;
export const awayPort = 18_545;
export const awayUrl = `http://127.0.0.1:${awayPort}`;
/** Ports of node i: network, status, JSON-RPC, its websocket, gRPC, metrics. */
export const port = (i, k) => 27_000 + i * 10 + k;
export const homeUrl = `http://127.0.0.1:${port(0, 2)}`;

export const brand = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", 'import { brand } from "./apps/web/src/config/brand.ts"; console.log(JSON.stringify(brand))'], { cwd: root, encoding: "utf8" }));
export const artifact = (name) => JSON.parse(readFileSync(path.join(contractsDir, `out/${name}.sol/${name}.json`), "utf8"));

export async function until(what, seconds, test) {
  const stop = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < stop) {
    try {
      const v = await test();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error(`Waited ${seconds}s for: ${what}${last ? `\n${last.message}` : ""}`);
}

export const buildContracts = (own) => own.run("build-contracts", "forge", ["build", "src", "script/Genesis.s.sol"], { cwd: contractsDir });

/** Clients of both chains and the usual ways to send. */
export function connect(evmId) {
  const awayChain = defineChain({ id: 31337, name: "Stand-in for Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [awayUrl] } } });
  const homeChain = defineChain({ id: evmId, name: "Own chain", nativeCurrency: { name: brand.token.name, symbol: brand.token.symbol, decimals: 18 }, rpcUrls: { default: { http: [homeUrl] } } });
  const away = createPublicClient({ chain: awayChain, transport: http(), pollingInterval: 300 });
  const home = createPublicClient({ chain: homeChain, transport: http(), pollingInterval: 300 });
  const wallet = (client, account) => createWalletClient({ account, chain: client.chain, transport: http(client.chain.rpcUrls.default.http[0]) });
  const mined = async (client, hash) => {
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`Transaction ${hash} failed`);
    return r;
  };
  const write = async (client, account, request) => {
    const { request: ready } = await client.simulateContract({ account, ...request });
    return mined(client, await wallet(client, account).writeContract(ready));
  };
  return { away, home, homeChain, wallet, mined, write };
}

/**
 * Makes everything up to the first block. `dir` gets the validators' folders; the stand-in must be running.
 * Amounts are in coins; the vault takes ten tokens for each. `fund` lists accounts that lock tokens before the start and so have coins in the first block: [address, whole coins].
 * `moreLocks` can add others. Returns what `programs` needs, as plain data.
 */
export async function makeNetwork(own, { dir, bin, chain, evmId, accounts, roles, fund, moreLocks, say }) {
  const inferd = (home, ...args) => execFileSync(bin, [...args, "--home", home], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const homes = Array.from({ length: N }, (_, i) => path.join(dir, `node${i}`));
  const { away, wallet, mined, write } = connect(evmId);
  const { owner, guardian } = accounts;
  const deploy = async (name, args) => {
    const { abi, bytecode } = artifact(name);
    const r = await mined(away, await wallet(away, owner).deployContract({ abi, bytecode: bytecode.object, args }));
    return { address: r.contractAddress, abi };
  };

  // --- validators ---
  say("Making four validators");
  const validators = homes.map((home, i) => {
    inferd(home, "init", `validator-${i}`, "--chain-id", chain);
    inferd(home, "keys", "add", "operator", "--keyring-backend", "test", `--key-type=${CURVE}`);
    const key = `0x${inferd(home, "keys", "unsafe-export-eth-key", "operator", "--keyring-backend", "test").trim().replace(/^0x/, "")}`;
    writeFileSync(path.join(home, "bridge.key"), key, { mode: 0o600 });
    return { home, i, account: privateKeyToAccount(key), id: inferd(home, "comet", "show-node-id").trim() };
  });

  // --- swap ---
  say("Launching the token and collecting locks");
  const supply = parseEther("1000000000");
  const token = await deploy("InferenceToken", [brand.token.name, brand.token.symbol, [owner.address], [supply]]);
  const head = await away.getBlock();
  const vault = await deploy("SwapVault", [token.address, owner.address, guardian.address, head.timestamp + 30n * 86_400n, parseEther("1000000"), parseEther("1")]);
  await write(away, owner, { ...token, functionName: "approve", args: [vault.address, supply] });
  const lock = (from, to, amount) => write(away, from, { ...vault, functionName: "lock", args: [to, amount * tokensPerCoin] });
  for (const v of validators) await lock(owner, v.account.address, parseEther("2000000"));
  for (const [to, whole] of fund) await lock(owner, to, parseEther(String(whole)));
  await moreLocks?.({ token, vault, lock, supply, count: validators.length + fund.length, accounts: validators.map((v) => v.account) });
  for (const v of validators) await mined(away, await wallet(away, owner).sendTransaction({ to: v.account.address, value: parseEther("5") }));

  const first = validators.map((v) => v.account.address).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  await write(away, owner, { ...vault, functionName: "proposeOpening", args: [first, first.map(() => 1_000_000n)] });
  await away.request({ method: "evm_increaseTime", params: [48 * 3600] });
  await away.request({ method: "evm_mine", params: [] });
  await write(away, owner, { ...vault, functionName: "open" });

  // --- first block ---
  say("Making the first block from the locks");
  const swapFile = path.join(dir, "swap.json");
  const contractsFile = path.join(dir, "contracts.json");
  inferd(homes[0], "genesis", "fetch-swap", swapFile, "--robinhood-rpc", awayUrl, "--vault", vault.address, "--block", "latest");
  // The script may only touch files below the repository, and `dir` can be anywhere.
  const work = path.join(contractsDir, "cache", `genesis-${chain}`);
  mkdirSync(work, { recursive: true });
  const inside = (f) => path.join(work, path.basename(f));
  copyFileSync(swapFile, inside(swapFile));
  await own.run("genesis", "forge", ["script", "script/Genesis.s.sol", "--tc", "Genesis"], { cwd: contractsDir, env: { GENESIS_SWAP: inside(swapFile), GENESIS_TIME: String(Math.floor(Date.now() / 1000)), GENESIS_CHAIN_ID: String(evmId), GENESIS_OUT: inside(contractsFile), GOV_MULTISIG: roles.multisig, GUARDIAN: roles.guardian, OPERATOR_VERIFIER: roles.verifier, REWARD_SIGNER: roles.rewardSigner } });
  for (const f of [contractsFile, `${contractsFile}.state`]) copyFileSync(inside(f), f);
  const genesis = (h) => path.join(h, "config/genesis.json");
  const gentxs = path.join(homes[0], "config/gentx");
  mkdirSync(gentxs, { recursive: true });
  for (const v of validators) {
    // Every validator builds the first block alone. The results must be the same file.
    if (v.i) writeFileSync(genesis(v.home), readFileSync(genesis(homes[0]))); // only the consensus defaults, from init
  }
  for (const v of validators) inferd(v.home, "genesis", "build", swapFile, contractsFile);
  const sums = validators.map((v) => createHash("sha256").update(readFileSync(genesis(v.home))).digest("hex"));
  if (new Set(sums).size !== 1) throw new Error("The validators built different first blocks");
  say("ok   every validator builds the same first block");
  for (const v of validators) inferd(v.home, "genesis", "gentx", "operator", "1000000000000000000000000aflip", "--chain-id", chain, "--keyring-backend", "test", "--moniker", `validator-${v.i}`, "--gas-prices", "1000000000aflip", "--output-document", path.join(gentxs, `gentx-${v.i}.json`));
  inferd(homes[0], "genesis", "collect-gentxs");
  inferd(homes[0], "genesis", "validate");
  for (const v of validators.slice(1)) writeFileSync(genesis(v.home), readFileSync(genesis(homes[0])));

  // Several nodes on one address are only allowed for tests.
  for (const v of validators) {
    const file = path.join(v.home, "config/config.toml");
    writeFileSync(file, readFileSync(file, "utf8").replace("addr_book_strict = true", "addr_book_strict = false").replace("allow_duplicate_ip = false", "allow_duplicate_ip = true"));
  }
  const { time, contracts } = JSON.parse(readFileSync(contractsFile, "utf8"));
  return {
    chain, evmId, validators: validators.map((v) => ({ i: v.i, id: v.id, address: v.account.address })),
    deployment: deploymentOf({ chainId: evmId, time, contracts, bridge: { chainId: 31337, token: token.address, vault: vault.address, gate: contracts.NativeGate } }),
  };
}

/** The first block's contracts in the shape of deployments/<chainId>.json. */
export function deploymentOf({ chainId, time, contracts: { NativeGate: _gate, ...contracts }, bridge }) {
  return { chainId, startBlock: 1, deployedAt: time, contracts, dealTokens: [], bridge };
}

/** Starts the programs of a network that `makeNetwork` made. `nodeRpc` is one node for all bridge programs instead of each one's own. */
export function programs(own, { dir, bin, nodeRpc, network: { chain, validators, deployment: { bridge } } }) {
  const home = (v) => path.join(dir, `node${v.i}`);
  return {
    startNode: (v) =>
      own.service(`node${v.i}`, bin, ["start", "--home", home(v), "--chain-id", chain, "--log_level", "warn",
        "--p2p.laddr", `tcp://127.0.0.1:${port(v.i, 0)}`, "--rpc.laddr", `tcp://127.0.0.1:${port(v.i, 1)}`, "--rpc.pprof_laddr", "",
        "--json-rpc.enable", "--json-rpc.address", `127.0.0.1:${port(v.i, 2)}`, "--json-rpc.ws-address", `127.0.0.1:${port(v.i, 3)}`, "--json-rpc.api", "eth,net,web3,txpool",
        "--grpc.address", `127.0.0.1:${port(v.i, 4)}`, "--grpc-web.enable=false", "--evm.geth-metrics-address", `127.0.0.1:${port(v.i, 5)}`,
        "--p2p.persistent_peers", validators.filter((o) => o !== v).map((o) => `${o.id}@127.0.0.1:${port(o.i, 0)}`).join(",")], {}),
    startBridge: (v, keyFile = "bridge.key") =>
      own.service(`bridge${v.i}`, bin, ["bridge", "--home", home(v), "--node-rpc", nodeRpc ?? `http://127.0.0.1:${port(v.i, 2)}`, "--robinhood-rpc", awayUrl, "--vault", bridge.vault, "--gate", bridge.gate,
        "--key-file", path.join(home(v), keyFile), "--interval", "1s", "--signers-every", "15", "--unsafe-latest", ...(v.i < 2 ? ["--deliver"] : [])], {}),
  };
}

/** Waits until the chain makes blocks and every node answers. */
export async function firstBlocks({ home, homeChain }) {
  await until("the first blocks", 60, async () => (await home.getBlockNumber()) >= 2n);
  for (let i = 0; i < N; i++) await until(`JSON-RPC of node ${i}`, 30, () => createPublicClient({ chain: homeChain, transport: http(`http://127.0.0.1:${port(i, 2)}`) }).getBlockNumber());
}
