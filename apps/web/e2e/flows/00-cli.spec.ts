import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { balance, chainTime, E18, fundCosts, send } from "../chain";
import { demo, expect, test } from "../fixtures";

const cli = path.resolve(__dirname, "../../../../packages/cli/dist/index.js");
const run = promisify(execFile);

test("CLI: launch claude pays the demo miner through the gateway and closes the channel", async () => {
  test.skip(!existsSync(cli), "The CLI is not built (pnpm --filter @infer/cli build)");
  // The CLI dates its channels by the computer's clock. The other specs move the chain's clock ahead, so this one runs first.
  expect(await chainTime() - Date.now() / 1000, "chain time has been moved ahead, start a fresh demo").toBeLessThan(3_600);
  const home = mkdtempSync(path.join(tmpdir(), "infer-e2e-"));
  try {
    const env = {
      ...process.env, HOME: home, INFER_HOME: path.join(home, ".infer"), INFER_KEYSTORE_PASSWORD: "local demo only", CHAIN_ID: String(demo.deployment.chainId), RPC_URL: demo.rpcUrl,
      DEPLOYMENTS_JSON: JSON.stringify(demo.deployment), GATEWAY_URL: demo.gatewayUrl, API_URL: demo.apiUrl, ...(demo.evidenceUrl ? { EVIDENCE_URL: demo.evidenceUrl } : {}),
    };
    const call = (...args: string[]) => run(process.execPath, [cli, ...args], { env, timeout: 90_000 });
    const made = await call("keys", "generate");
    const address = /0x[0-9a-fA-F]{40}/.exec(made.stdout + made.stderr)![0] as Hex;
    await fundCosts(address);
    await send(privateKeyToAccount(demo.funder.privateKey), "InferenceToken", "transfer", [address, 100n * E18]);

    const had = await balance(address);
    const agent = path.join(home, "agent");
    writeFileSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(__dirname, "../support/agent.mjs")}" "$@"\n`, { mode: 0o755 });
    const settings = path.join(home, ".claude.json");
    writeFileSync(settings, "{}");
    const out = await call("launch", "claude", "--miner", demo.miners.honest, "--model", "infer-ref-a", "--budget", "20", "--max-channel", "10", "--top-up", "5", "--exec", agent, "--", "--print", "hi");
    const line = JSON.parse(/^AGENT (.*)$/m.exec(out.stdout)![1]!) as { role: string; text: string; args: string[] };
    expect(line.role).toBe("assistant");
    expect(line.text.length).toBeGreaterThan(0);
    expect(line.args).toEqual(["--print", "hi"]);
    expect(out.stderr).toMatch(/is settled\. Paid /);
    expect(readFileSync(settings, "utf8")).toBe("{}"); // the user's own settings stay as they were
    const left = await balance(address);
    expect(left).toBeLessThan(had);
    expect(left).toBeGreaterThan(had - E18);

    // Limits that do not nest are refused before anything is paid.
    await expect(call("launch", "claude", "--miner", demo.miners.honest, "--model", "infer-ref-a", "--budget", "5", "--max-channel", "10", "--top-up", "5", "--exec", agent)).rejects.toThrow();
    expect(await balance(address)).toBe(left);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
