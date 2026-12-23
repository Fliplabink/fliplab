import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseDeployment, type ContractName, type Deployment } from "@infer/config";
import { createTestClient, createWalletClient, http, publicActions, walletActions, type Abi, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { contractAbis } from "../src/index.js";

const contracts = fileURLToPath(new URL("../../../packages/contracts", import.meta.url));
/** Where compiled artifacts come from. Stale ones only cost a recompile; INFER_FORGE_BUILD can name a fresher copy. */
const build = process.env.INFER_FORGE_BUILD ?? contracts;
const has = (bin: string) => { try { execFileSync(bin, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
/** Tests that need the real contracts skip when Foundry or the compiled deploy script is not there. */
export const canDeploy = has("anvil") && has("forge") && existsSync(path.join(build, "out/Deploy.s.sol")) && existsSync(path.join(contracts, "../config/params.json"));

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});
/** Well-known local development accounts. */
export const devAccount = (i: number) => mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i });
export const devKey = (i: number): Hex => `0x${Buffer.from(devAccount(i).getHdKey().privateKey!).toString("hex")}`;

export type LocalChain = Awaited<ReturnType<typeof deployLocal>>;
/** Twice what the deployed registry asks for, plus room for open work, so no test depends on the amounts in params.ts. */
export const ampleStake = async (c: { read: LocalChain["read"] }): Promise<bigint> => 2n * (await c.read<bigint>("MinerRegistry", "requiredStake", [0n])) + 1_000n * 10n ** 18n;
/** Own anvil on a free port and a private copy of the Foundry project, so parallel runs do not share any file. */
export async function deployLocal(env: Record<string, string> = {}) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(path.join(tmpdir(), "infer-anvil-"));
  const root = path.join(dir, "packages/contracts");
  const anvil: ChildProcess = spawn("anvil", ["--port", String(port), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
  const stop = () => { anvil.kill(); rmSync(dir, { recursive: true, force: true }); };
  try {
    mkdirSync(root, { recursive: true });
    mkdirSync(path.join(dir, "deployments"));
    for (const [from, p] of [[contracts, "foundry.toml"], [contracts, "src"], [contracts, "script"], [build, "out"], [build, "cache"]] as const)
      if (existsSync(path.join(from, p))) cpSync(path.join(from, p), path.join(root, p), { recursive: true, preserveTimestamps: true });
    for (const p of ["lib", "node_modules"]) symlinkSync(path.join(contracts, p), path.join(root, p));
    mkdirSync(path.join(dir, "packages/config"));
    cpSync(path.join(contracts, "../config/params.json"), path.join(dir, "packages/config/params.json"));

    const chain = { ...foundry, rpcUrls: { default: { http: [url] } } };
    const client = createTestClient({ chain, mode: "anvil", transport: http(url) }).extend(publicActions).extend(walletActions);
    for (let i = 0; ; i++) {
      try { await client.getChainId(); break; } catch (e) { if (i > 50) throw e; await new Promise((r) => setTimeout(r, 100)); }
    }
    // --slow: sent in parallel, a transaction can arrive out of order on a busy machine, and anvil then keeps the rest queued for good.
    await promisify(execFile)("forge", ["script", "script/Deploy.s.sol", "--rpc-url", url, "--broadcast", "--slow", "--private-key", devKey(0), "--offline"], {
      timeout: 170_000, cwd: root, env: { ...process.env, TOKEN_NAME: "Test Token", TOKEN_SYMBOL: "TEST", ...env }, maxBuffer: 64 * 1024 * 1024,
    });
    const deployment: Deployment = parseDeployment(readFileSync(path.join(dir, "deployments/31337.json"), "utf8"));

    const send = async (from: number, contract: ContractName, functionName: string, args: readonly unknown[] = []) => {
      const account = devAccount(from);
      const wallet = createWalletClient({ account, chain, transport: http(url) });
      const { request, result } = await client.simulateContract({ account, address: deployment.contracts[contract], abi: contractAbis[contract] as Abi, functionName, args });
      const receipt = await client.waitForTransactionReceipt({ hash: await wallet.writeContract(request as never), pollingInterval: 50 });
      if (receipt.status !== "success") throw new Error(`${contract}.${functionName} reverted`);
      return result as Hex;
    };
    const read = <T>(contract: ContractName, functionName: string, args: readonly unknown[] = []) =>
      client.readContract({ address: deployment.contracts[contract], abi: contractAbis[contract] as Abi, functionName, args }) as Promise<T>;
    const warp = async (seconds: number) => { await client.increaseTime({ seconds }); await client.mine({ blocks: 1 }); };
    return { url, deployment, client, send, read, warp, stop };
  } catch (e) {
    stop();
    throw e;
  }
}
