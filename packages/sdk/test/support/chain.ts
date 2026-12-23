import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localDemo, parseDeployment, type Deployment } from "@infer/config";
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const run = promisify(execFile);
const contractsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../contracts");

/** Well-known anvil accounts (public test mnemonic). */
export const anvilKeys = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
] as const satisfies readonly Hex[];

export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export type TestChain = { chain: Chain; rpcUrl: string; deployment: Deployment; warp(seconds: number): Promise<void>; stop(): Promise<void>; wallet(key: Hex): ReturnType<typeof createWalletClient> };

type StakeReader = { registry: { requiredStake(capacityGn: bigint): Promise<bigint> } };
/** Twice what the deployed registry asks for, plus room for open work, so no test depends on the amounts in params.ts. */
export const ampleStake = async (client: StakeReader, capacityGn = 0n): Promise<bigint> => 2n * (await client.registry.requiredStake(capacityGn)) + 1_000n * 10n ** 18n;

/** Private anvil plus the real deploy script, run from its own project root so no shared deployment file is written. */
export async function startChain(): Promise<TestChain> {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil: ChildProcess = spawn("anvil", ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  // A fixed place per package keeps the compiler cache, so only the first run compiles.
  const dir = path.join(process.cwd(), "node_modules/.cache/infer-test-chain");
  rmSync(path.join(dir, "packages"), { recursive: true, force: true });
  rmSync(path.join(dir, "deployments"), { recursive: true, force: true });
  const stop = async () => void anvil.kill();
  try {
    const chain = defineChain({ ...localDemo, rpcUrls: { default: { http: [rpcUrl] } } }) as Chain;
    const pub = createPublicClient({ chain, transport: http(rpcUrl) });
    for (let i = 0; ; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch (e) {
        if (i > 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const root = path.join(dir, "packages/contracts");
    mkdirSync(root, { recursive: true });
    mkdirSync(path.join(dir, "packages/config"));
    mkdirSync(path.join(dir, "deployments"));
    for (const n of ["src", "script", "lib", "node_modules"]) symlinkSync(path.join(contractsDir, n), path.join(root, n));
    copyFileSync(path.join(contractsDir, "foundry.toml"), path.join(root, "foundry.toml"));
    copyFileSync(path.join(contractsDir, "../config/params.json"), path.join(dir, "packages/config/params.json"));
    await run("forge", ["script", "script/Deploy.s.sol", "--root", root, "--rpc-url", rpcUrl, "--broadcast", "--slow", "--offline", "--private-key", anvilKeys[0], "--out", path.join(dir, "out"), "--cache-path", path.join(dir, "cache")], {
      cwd: root, env: { ...process.env, TOKEN_NAME: "Test Token", TOKEN_SYMBOL: "TEST", FOUNDRY_OFFLINE: "true" }, maxBuffer: 1 << 26,
    });
    const deployment = parseDeployment(readFileSync(path.join(dir, "deployments/31337.json"), "utf8"));
    const test = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
    return {
      chain, rpcUrl, deployment, stop,
      warp: async (seconds) => {
        await test.increaseTime({ seconds });
        await test.mine({ blocks: 1 });
      },
      wallet: (key) => createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpcUrl) }),
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
