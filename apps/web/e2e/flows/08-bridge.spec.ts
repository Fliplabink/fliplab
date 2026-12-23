import { createPublicClient, erc20Abi, http } from "viem";
import { getChain } from "@infer/config";
import { E18, newWallet, ownChain, pub } from "../chain";
import { confirmed, demo, expect, test, useWallet } from "../fixtures";

test("bridge: coins leave for the token's chain, arrive there as tokens, and come back", async ({ page }) => {
  test.skip(!ownChain, "needs our own chain: pnpm demo --l1");
  test.setTimeout(150_000);
  const { token } = demo.deployment.bridge!;
  const away = createPublicClient({ chain: getChain(31337), transport: http(demo.awayRpcUrl) });
  const tokens = (a: `0x${string}`) => away.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const me = await newWallet(100n);
  await useWallet(page, me);
  await page.goto("/bridge");
  await page.getByRole("button", { name: "To Local demo chain", exact: true }).click();
  await page.getByLabel(/^Amount/).fill("40");
  await page.getByRole("button", { name: "Move to Local demo chain" }).click();
  await confirmed(page, "Move to Local demo chain");
  await expect(page.getByRole("row").filter({ hasText: "40" }).getByText("Arrived")).toBeVisible({ timeout: 60_000 });
  expect(await tokens(me.address)).toBe(400n * E18);

  // Back again. The wallet has to change networks, and needs that network's own coin for costs.
  await away.request({ method: "anvil_setBalance", params: [me.address, "0x8ac7230489e80000"] } as never);
  const before = await pub.getBalance({ address: me.address });
  await page.getByRole("button", { name: new RegExp(`^To ${getChain(demo.deployment.chainId).name}`) }).click();
  await page.getByRole("button", { name: "Switch to Local demo chain" }).first().click();
  await page.getByLabel(/^Amount/).fill("150");
  await page.getByRole("button", { name: new RegExp(`^Move to ${getChain(demo.deployment.chainId).name}`) }).click();
  await confirmed(page, `Move to ${getChain(demo.deployment.chainId).name}`);
  await expect(page.getByRole("row").filter({ hasText: "150" }).getByText("Arrived")).toBeVisible({ timeout: 60_000 });
  expect(await tokens(me.address)).toBe(250n * E18);
  expect(await pub.getBalance({ address: me.address })).toBe(before + 15n * E18);
});
