import { balance, E18, newWallet, pub } from "../chain";
import { demo, expect, test, useWallet } from "../fixtures";

test("faucet: a new wallet gets test tokens once, then has to wait", async ({ page }) => {
  test.skip(!demo.faucetUrl, "The faucet is not part of this stack");
  const info = (await (await page.request.get(`${demo.faucetUrl}/v1/faucet`)).json()) as { amount: string };
  const me = await newWallet(0n);
  const had = await balance(me.address);
  await useWallet(page, me);
  await page.goto("/faucet");
  await expect(page.getByLabel("Address")).toHaveValue(new RegExp(me.address, "i"));
  await page.getByRole("button", { name: "Get test tokens" }).click();
  await expect(page.getByText(/arrived\./)).toBeVisible({ timeout: 45_000 });
  expect(await balance(me.address)).toBe(had + BigInt(info.amount));
  expect(await balance(me.address)).toBeGreaterThanOrEqual(E18);
  expect(await pub.getBalance({ address: me.address })).toBeGreaterThan(0n);
  await page.getByRole("button", { name: "Get test tokens" }).click();
  await expect(page.getByText(/You can ask again/).last()).toBeVisible();
  await expect(page.getByText(/already received test tokens/)).toBeVisible();
  expect(await balance(me.address)).toBe(had + BigInt(info.amount));
});
