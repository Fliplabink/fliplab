import { advance, at, balance, chainTime, deadMiner, E18, eventArg, expectBalance, keeperGas, newWallet, read, send } from "../chain";
import { demo, expect, openInference, test, useWallet } from "../fixtures";

test.describe("the buyer gets the money back without anyone's help", () => {
  test.beforeAll(() => keeperGas(false));
  test.afterAll(() => keeperGas(true));

  test("nobody takes the request: the fee comes back after the deadline", async ({ page }) => {
    const miner = await deadMiner();
    const me = await newWallet();
    await useWallet(page, me);
    await openInference(page, miner.address);
    await page.getByRole("radio", { name: /Buy one answer/ }).check();
    await page.getByLabel("Your message").fill("Is anyone there?");
    await page.getByLabel(/^Fee/).fill("3");
    await page.getByRole("button", { name: "Pay and ask" }).click();
    await expect(page.getByText(/Waiting for the miner to take it/)).toBeVisible({ timeout: 45_000 });
    await expectBalance(me.address, 997n * E18);
    await page.getByRole("link", { name: "Open the session" }).click();
    await expect(page.getByRole("button", { name: "Cancel and refund" })).toBeVisible();
    await advance(400);
    await page.getByRole("button", { name: "Refund the fee" }).click();
    await expect(page.getByText("Refunded", { exact: true }).first()).toBeVisible({ timeout: 45_000 });
    await expectBalance(me.address, 1_000n * E18);
  });

  test("a miner accepts and then goes silent: refund, and the miner pays a penalty", async ({ page }) => {
    const miner = await deadMiner("e2e-goes-silent", `0x${"6e".repeat(32)}`);
    const me = await newWallet();
    await send(me.account, "InferenceToken", "approve", [at("SessionEscrow"), 5n * E18]);
    const posted = await send(me.account, "SessionEscrow", "postRequest", [{
      agent: me.address, modelHash: miner.modelHash, maxLatencyMs: 60_000, flops: 0n, confidential: false, fee: 5n * E18, acceptDeadline: BigInt((await chainTime()) + 600), requestCommitment: `0x${"11".repeat(32)}`, preferredMiner: miner.address,
    }]);
    const id = eventArg<`0x${string}`>(posted, "SessionEscrow", "SessionRequested", "sessionId");
    await send(miner.account, "SessionEscrow", "accept", [id]);
    const stake = await read<bigint>("MinerRegistry", "stakeOf", [miner.address]);
    await useWallet(page, me);
    await page.goto(`/sessions/${id}`);
    await expect(page.getByText(/left to submit a result/)).toBeVisible();
    const [submitBy] = await read<readonly [bigint, bigint]>("SessionEscrow", "deadlinesOf", [id]);
    await advance(Number(submitBy) - (await chainTime()) + 5);
    await page.getByRole("button", { name: "Refund the fee" }).click();
    await expect(page.getByText("Refunded", { exact: true }).first()).toBeVisible({ timeout: 45_000 });
    await expectBalance(me.address, 1_000n * E18);
    expect(await read<bigint>("MinerRegistry", "stakeOf", [miner.address])).toBeLessThan(stake);
    await page.goto("/disputes");
    await page.getByRole("tab", { name: "Stake taken" }).click();
    await expect(page.getByText("Did not deliver").first()).toBeVisible();
  });

  test("a channel whose miner is gone is closed from the buyer's side, and the deposit comes back", async ({ page }) => {
    const miner = await deadMiner("e2e-gone", `0x${"7e".repeat(32)}`);
    const me = await newWallet();
    await useWallet(page, me);
    await openInference(page, miner.address);
    await page.getByLabel(/^Deposit/).fill("20");
    await page.getByRole("button", { name: "Open channel" }).click();
    await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 45_000 });
    await page.getByLabel("Your message").fill("Hello?");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: /\w/ }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByLabel("Your message")).toHaveValue("Hello?"); // nothing was charged and the text is not lost
    await page.getByRole("complementary", { name: "Setup" }).getByRole("link", { name: /0x/ }).first().click();
    await page.getByText("The miner does not answer").click();
    await page.getByRole("button", { name: "Close without the miner" }).click();
    await expect(page.getByText(/either side can still post a newer signed state/)).toBeVisible({ timeout: 45_000 });
    const { challengePeriod } = await read<{ challengePeriod: bigint }>("ComputeChannel", "getParams");
    await advance(Number(challengePeriod) + 100);
    await page.getByRole("button", { name: "Settle the channel" }).click();
    await expect.poll(() => balance(me.address), { timeout: 45_000 }).toBe(1_000n * E18);
  });
});

test("the keeper refunds an expired request while the buyer is away", async ({ page }) => {
  test.skip(!demo.keeper, "This stack has no keeper");
  const miner = await deadMiner("e2e-keeper", `0x${"8e".repeat(32)}`);
  const me = await newWallet();
  await send(me.account, "InferenceToken", "approve", [at("SessionEscrow"), 5n * E18]);
  const posted = await send(me.account, "SessionEscrow", "postRequest", [{
    agent: me.address, modelHash: miner.modelHash, maxLatencyMs: 60_000, flops: 0n, confidential: false, fee: 5n * E18, acceptDeadline: BigInt((await chainTime()) + 300), requestCommitment: `0x${"22".repeat(32)}`, preferredMiner: miner.address,
  }]);
  const id = eventArg<`0x${string}`>(posted, "SessionEscrow", "SessionRequested", "sessionId");
  await advance(310);
  await expect.poll(() => balance(me.address), { timeout: 60_000 }).toBe(1_000n * E18);
  await useWallet(page, me);
  await page.goto(`/sessions/${id}`);
  await expect(page.getByText("Refunded", { exact: true }).first()).toBeVisible({ timeout: 45_000 });
});
