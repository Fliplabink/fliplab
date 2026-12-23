#!/usr/bin/env node
/**
 * Our own chain on this computer, started the way the real one will be (see network.mjs).
 * Usage: pnpm demo:chain [--check]. With --check it tests the network, prints what it found and stops.
 */
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, erc20Abi, formatEther, http, keccak256, parseEther } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { artifact, awayPort, awayUrl, buildContracts, connect, firstBlocks, homeUrl, makeNetwork, N, port, programs, until } from "./network.mjs";
import { portIsFree, Processes, sleep } from "../scripts/server/processes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const state = path.join(root, "demo/.state/chain");
const bin = path.join(state, "inferd");
const direct = process.argv[1] === fileURLToPath(import.meta.url);
const check = direct && process.argv.includes("--check");
export const EVM_ID = 35472;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const started = Date.now();
let say = (t) => console.log(`[chain ${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s] ${t}`);
let ending;
let processes;
function end(error) {
  ending ??= (async () => {
    if (error) console.error(`[chain] ${error.stack ?? error}`);
    if (processes.owner) await processes.stop();
    process.exit(error ? 1 : 0);
  })();
  return ending;
}

const expect = (ok, text) => {
  if (!ok) throw new Error(`Check failed: ${text}`);
  say(`ok   ${text}`);
};

/**
 * Starts everything and returns once the chain makes blocks. `fund` lists accounts that lock tokens before the start and
 * so have coins in the first block: [address, whole coins].
 */
export async function startNetwork(own, { fund = [], log, roles = {} } = {}) {
  processes = own;
  if (log) say = log;
  mkdirSync(state, { recursive: true });
  const homes = Array.from({ length: N }, (_, i) => path.join(state, `node${i}`));
  for (const h of homes) rmSync(h, { recursive: true, force: true });
  for (const p of [awayPort, ...homes.flatMap((_, i) => [0, 1, 2, 3, 4, 5].map((k) => port(i, k)))]) if (!(await portIsFree(p))) throw new Error(`Port ${p} is in use`);

  say("Building the node and the contracts");
  await Promise.all([processes.run("build-node", "go", ["build", "-o", bin, "./cmd/inferd"], { cwd: path.join(root, "chain") }), buildContracts(processes)]);

  processes.service("anvil", "anvil", ["--port", String(awayPort), "--chain-id", "31337", "--block-time", "1", "--mixed-mining", "--silent"]);
  const { away, home, homeChain, wallet, mined, write } = connect(EVM_ID);
  await until("anvil", 20, () => away.getBlockNumber());
  const [owner, guardian, alice, bob, multisig, verifier, rewardSigner] = Array.from({ length: 7 }, (_, i) => mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }));
  let locks;
  const network = await makeNetwork(processes, {
    dir: state, bin, chain: "fliplab-local-1", evmId: EVM_ID, accounts: { owner, guardian }, fund, say,
    roles: { multisig: multisig.address, guardian: guardian.address, verifier: verifier.address, rewardSigner: rewardSigner.address, ...roles },
    async moreLocks(made) {
      locks = made;
      const { token, vault, lock, supply, count } = made;
      await lock(owner, alice.address, parseEther("5000"));
      await write(away, owner, { ...token, functionName: "transfer", args: [bob.address, parseEther("20000")] });
      await write(away, bob, { ...token, functionName: "approve", args: [vault.address, supply] });
      await lock(bob, bob.address, parseEther("700"));
      await write(away, bob, { ...vault, functionName: "refund", args: [BigInt(count + 1)] });
    },
  });

  const { startNode, startBridge } = programs(processes, { dir: state, bin, network });
  const { deployment } = network;
  const gate = { address: deployment.bridge.gate, abi: artifact("NativeGate").abi };
  // The checks give one validator another key, so they need its account and folder.
  const validators = network.validators.map((v) => ({ ...v, home: homes[v.i], account: locks.accounts[v.i] }));
  say("Starting the validators");
  validators.forEach(startNode);
  await firstBlocks({ home, homeChain });
  validators.forEach((v) => startBridge(v));
  say(`Running. RPC ${homeUrl}, chain id ${EVM_ID}, vault ${deployment.bridge.vault}, gate ${gate.address}`);
  writeFileSync(path.join(state, "network.json"), JSON.stringify({ rpc: homeUrl, awayRpc: awayUrl, deployment }, null, 1));
  const { token, vault, lock, supply } = locks;
  return { deployment, rpc: homeUrl, awayRpc: awayUrl, inside: { home, away, wallet, write, mined, lock, token, vault, gate, list: deployment.contracts, supply, alice, bob, validators, startNode, startBridge, homeChain } };
}

async function checkNetwork({ home, away, wallet, write, mined, lock, token, vault, gate, list, supply, alice, bob, validators, startNode, startBridge, homeChain }) {
  // --- checks ---
  const read = (client, c, functionName, args = []) => client.readContract({ ...c, functionName, args });
  const balance = (a) => home.getBalance({ address: a });
  const native = { address: NATIVE, abi: erc20Abi };
  expect((await home.getChainId()) === EVM_ID, `wallets see chain ${EVM_ID}`);
  expect((await balance(alice.address)) === parseEther("5000"), "ten locked tokens became one coin in the first block");
  expect((await balance(bob.address)) === 0n, "a refunded lock did not");
  const [inVault, out] = [await read(away, vault, "totalLocked"), await read(home, gate, "backed")];
  expect(inVault === out, `the vault holds tokens for ${formatEther(inVault)} coins, and as many are backed`);
  expect((await balance(gate.address)) === supply / 10n - inVault, "the gate holds the rest of the supply");

  await mined(home, await wallet(home, alice).sendTransaction({ to: bob.address, value: parseEther("10") }));
  await write(home, alice, { ...native, functionName: "transfer", args: [bob.address, parseEther("5")] });
  expect((await balance(bob.address)) === parseEther("15"), "coins can be sent as coins and as an ERC-20");

  const reserve = list.RewardReserve;
  const before = await balance(reserve);
  const t0 = (await home.getBlock()).timestamp;
  await sleep(4_000);
  const grown = (await balance(reserve)) - before;
  const seconds = (await home.getBlock()).timestamp - t0;
  const perDay = Number(formatEther(grown)) / Number(seconds) * 86_400;
  expect(perDay > 6_000 && perDay < 13_000, `block rewards reach the reserve, about ${Math.round(perDay)} a day (9000 planned)`);

  // both directions
  await lock(bob, bob.address, parseEther("300"));
  const bobStart = await balance(bob.address);
  await until("a lock to arrive", 40, async () => (await balance(bob.address)) === bobStart + parseEther("300"));
  say("ok   tokens locked on Robinhood Chain arrive as coins");
  const tokens = await read(away, token, "balanceOf", [alice.address]);
  await write(home, alice, { ...gate, functionName: "exit", args: [alice.address], value: parseEther("40") });
  await until("an exit to arrive", 40, async () => (await read(away, token, "balanceOf", [alice.address])) === tokens + parseEther("400"));
  say("ok   coins sent back arrive as tokens");
  expect((await read(away, vault, "totalLocked")) === (await read(home, gate, "backed")), "both ends still match");

  // attacks
  const refused = async (text, client, c, functionName, args, error) => {
    try {
      await client.simulateContract({ account: alice, ...c, functionName, args });
    } catch (e) {
      return expect(e.message.includes(error), `${text} (${error})`);
    }
    throw new Error(`Check failed: ${text}`);
  };
  const [signatures] = await read(home, gate, "signaturesFor", [await read(away, vault, "releaseDigest", [0n, alice.address, parseEther("40")])]);
  expect(signatures.length >= 3, "the signatures of a transfer are public");
  await refused("a transfer cannot be paid twice", away, vault, "release", [0n, alice.address, parseEther("40"), signatures], "AlreadyReleased");
  await refused("a signature cannot be used for another transfer", away, vault, "release", [1n, alice.address, parseEther("40"), signatures.slice(0, 1)], "NotEnoughPower");
  await refused("a transfer needs signatures", away, vault, "release", [1n, alice.address, parseEther("40"), []], "NotEnoughPower");
  await refused("a stranger cannot publish signatures", home, gate, "shareSignature", [keccak256("0x01"), await alice.sign({ hash: keccak256("0x01") })], "OnlySigner");
  await refused("a stranger cannot replace the signers", away, vault, "setSigners", [2n, [alice.address], [1n], []], "NotEnoughPower");

  // one validator down
  await Promise.all([processes.halt("node3"), processes.halt("bridge3")]);
  const h = await home.getBlockNumber();
  await until("blocks with one validator down", 40, async () => (await home.getBlockNumber()) >= h + 5n);
  say("ok   the chain goes on without one of four validators");
  const again = await balance(bob.address);
  await lock(bob, bob.address, parseEther("20"));
  await until("a transfer with one validator down", 40, async () => (await balance(bob.address)) === again + parseEther("20"));
  say("ok   so does the bridge");
  // two down: no blocks, and no wrong ones either
  await processes.halt("bridge2");
  await processes.halt("node2");
  await sleep(3_000);
  const stopped = await home.getBlockNumber();
  await sleep(8_000);
  expect((await home.getBlockNumber()) === stopped, "with two of four down the chain waits instead of splitting");
  startNode(validators[2]);
  startNode(validators[3]);
  await until("blocks after both came back", 90, async () => (await home.getBlockNumber()) >= stopped + 5n);
  const nodeBlock = (i, n) => createPublicClient({ chain: homeChain, transport: http(`http://127.0.0.1:${port(i, 2)}`) }).getBlock({ blockNumber: n });
  const hashes = await until("all nodes to catch up", 60, async () => (await Promise.all([0, 1, 2, 3].map((i) => nodeBlock(i, stopped + 3n)))).map((b) => b.hash));
  expect(new Set(hashes).size === 1, "after a restart all four have the same blocks");

  // a separate bridge key takes over on both ends
  const fresh = `0x${createHash("sha256").update("local bridge key").digest("hex")}`;
  const freshAccount = privateKeyToAccount(fresh);
  writeFileSync(path.join(validators[3].home, "bridge-2.key"), fresh, { mode: 0o600 });
  await mined(home, await wallet(home, alice).sendTransaction({ to: freshAccount.address, value: parseEther("10") }));
  await write(home, validators[3].account, { ...gate, functionName: "setBridgeKey", args: [freshAccount.address] });
  startBridge(validators[2]);
  startBridge(validators[3], "bridge-2.key");
  for (const [client, c, name] of [[away, vault, "vault"], [home, gate, "gate"]]) {
    await until(`the new signers at the ${name}`, 90, async () => (await read(client, c, "signers"))[0].includes(freshAccount.address));
    say(`ok   the ${name} follows a change of the validators' keys`);
  }
  const last = await balance(bob.address);
  await lock(bob, bob.address, parseEther("7"));
  await until("a transfer with the new signers", 40, async () => (await balance(bob.address)) === last + parseEther("7"));
  say("ok   transfers work with the new signers");
  expect((await read(away, vault, "totalLocked")) === (await read(home, gate, "backed")), "both ends still match");
  say("All checks passed");
}

if (direct) {
  mkdirSync(state, { recursive: true });
  const own = new Processes(state, (e) => void end(e));
  processes = own;
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => void end());
  own.takeOver().then(() => startNetwork(own)).then(async ({ inside }) => {
    if (!check) return;
    await checkNetwork(inside);
    await end();
  }).catch(end);
}
