import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fillDoc } from "../src/lib/doc-values";

const source = readFileSync(new URL("../src/content/docs/miners.md", import.meta.url), "utf8");
it("explains the mining key only where the accounts exist", () => {
  const [without, withAccounts] = [fillDoc(source, false, false), fillDoc(source, false, true)];
  for (const text of [without, withAccounts]) expect(text).not.toMatch(/\{\{/);
  expect(without).not.toMatch(/OWNER_WALLET|miner account/);
  expect(without).toContain("Save the key file");
  expect(withAccounts).toContain("## Your wallet and the mining key");
  expect(withAccounts).not.toContain("Save the key file");
  expect(withAccounts).toMatch(/\| `OWNER_WALLET` \|/);
});
