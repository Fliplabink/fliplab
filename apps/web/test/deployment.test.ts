import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { contractNames } from "@infer/config";
import { expect, it } from "vitest";
import { loadDeployment } from "../scripts/deployment";

const file = JSON.stringify({
  chainId: 31337, startBlock: 0, deployedAt: 0, dealTokens: [], contracts: Object.fromEntries(contractNames.map((n, i) => [n, `0x${(i + 1).toString(16).padStart(40, "0")}`])),
});

it("a mainnet build without contract addresses fails unless that is wanted", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deployments-"));
  expect(() => loadDeployment({ dir, chainId: 4663, allowMissing: false })).toThrow("deployments/4663.json is missing");
  expect(loadDeployment({ dir, chainId: 4663, allowMissing: true })).toBe("");
  expect(loadDeployment({ dir, chainId: 46630, allowMissing: false })).toBe("");
  for (const n of [4663, 31337]) writeFileSync(path.join(dir, `${n}.json`), file);
  expect(() => loadDeployment({ dir, chainId: 4663, allowMissing: true })).toThrow("is for chain 31337");
  expect(JSON.parse(loadDeployment({ dir, chainId: 31337, allowMissing: false })).chainId).toBe(31337);
});
