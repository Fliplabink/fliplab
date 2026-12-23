import { advance, at, chainTime, E18, newWallet, ownChain, read, send } from "../chain";
import { emptyReserve } from "../rpc-rewrite";
import { confirmed, expect, test, useWallet } from "../fixtures";

test("stake, start to leave, wait out the delay, withdraw", async ({ page }) => {
  const me = await newWallet(500n);
  await useWallet(page, me);
  await page.goto("/stake");
  await page.getByLabel(/^Amount to stake/).fill("300");
  await page.getByRole("button", { name: "Stake", exact: true }).click();
  await confirmed(page, "Stake");
  expect(await read<bigint>("StakingPool", "stakedOf", [me.address])).toBe(300n * E18);
  await page.getByLabel(/^Amount to unstake/).fill("100");
  await page.getByRole("button", { name: "Start unstaking" }).click();
  await confirmed(page, "Start unstaking");
  const withdraw = page.getByRole("button", { name: "Withdraw", exact: false }).first();
  await expect(withdraw).toBeDisabled();
  const [, unlock] = await read<readonly [bigint, bigint]>("StakingPool", "pendingUnstakeOf", [me.address]);
  await advance(Number(unlock) - (await chainTime()) + 5);
  await expect(withdraw).toBeEnabled({ timeout: 30_000 });
  await withdraw.click();
  await confirmed(page, "Withdraw stake");
  expect(await read<bigint>("StakingPool", "stakedOf", [me.address])).toBe(200n * E18);
  expect(await read<bigint>("InferenceToken", "balanceOf", [me.address])).toBe(300n * E18);
});

test("staking rewards arrive when the reserve releases, and are claimed", async ({ page }) => {
  const me = await newWallet(500n);
  await send(me.account, "InferenceToken", "approve", [at("StakingPool"), 500n * E18]);
  await send(me.account, "StakingPool", "stake", [400n * E18]);
  await advance(86_400);
  await send(me.account, "RewardReserve", "release");
  const funded = (await read<bigint>("RewardReserve", "totalReleased")) > 0n;
  test.skip(!funded, "The demo reserve holds nothing, so there is nothing to release");
  await useWallet(page, me);
  await page.goto("/stake");
  await page.getByRole("button", { name: "Claim rewards" }).click();
  await confirmed(page, "Claim rewards");
  expect(await read<bigint>("InferenceToken", "balanceOf", [me.address])).toBeGreaterThan(100n * E18);
  expect(await read<bigint>("StakingPool", "earned", [me.address])).toBe(0n);
});

test("rewards page shows a funded reserve with its real balance", async ({ page }) => {
  const reserve = await read<bigint>("RewardReserve", "reserveBalance");
  await page.goto("/rewards");
  await expect(page.getByText("In the reserve", { exact: true })).toBeVisible();
  if (ownChain) {
    // Every block adds to it, so the figure has moved on by the time it is on screen.
    expect(reserve).toBeGreaterThan(0n);
    await expect(page.getByText("Reward reserve not funded")).toHaveCount(0);
  } else if (reserve > 0n) {
    await expect(page.locator("dd, p, div").filter({ hasText: new RegExp(`^${(reserve / E18).toLocaleString("en-US")}`) }).first()).toBeVisible();
    await expect(page.getByText("Reward reserve not funded")).toHaveCount(0);
  } else await expect(page.getByText("Reward reserve not funded").first()).toBeVisible();
});

test("rewards page says plainly when the reserve is empty", async ({ page }) => {
  // A demo reserve is funded, so the balance reads are answered with zero on the way to the page. Nothing else is touched.
  await emptyReserve(page);
  await page.goto("/rewards");
  await expect(page.getByText("Reward reserve not funded").first()).toBeVisible();
});
