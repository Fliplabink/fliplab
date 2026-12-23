import { advance, balance, deadMiner, E18, expectBalance, keeperGas, newWallet } from "../chain";
import { confirmed, expect, test, useWallet } from "../fixtures";

test.beforeAll(() => keeperGas(false));
test.afterAll(() => keeperGas(true));

test("compute units: offer, buy, redeem, the miner fails to deliver, and each side gets its own money back", async ({ page, browser }) => {
  const modelId = `e2e-units-${Date.now()}`;
  const miner = await deadMiner(modelId, `0x${Date.now().toString(16).padStart(64, "8")}`);
  await useWallet(page, miner);
  await page.goto("/units");
  await page.getByRole("tab", { name: "Offer capacity" }).click();
  await page.getByLabel(/^Price per unit/).fill("10");
  await page.getByLabel(/^Your bond per unit/).fill("15");
  await page.getByLabel("Units", { exact: true }).fill("5");
  await page.getByRole("button", { name: "Lock bond and offer" }).click();
  await confirmed(page, "Create reservation");

  const me = await newWallet(100n);
  const buyer = await (await browser.newContext()).newPage();
  await useWallet(buyer, me);
  await buyer.goto("/units");
  const row = buyer.getByRole("row").filter({ hasText: modelId });
  await row.getByRole("button", { name: /Buy units/ }).click({ timeout: 45_000 });
  await buyer.getByRole("dialog").getByLabel("Units").fill("2");
  await buyer.getByRole("dialog").getByRole("button", { name: "Pay and reserve" }).click();
  await expect(buyer.getByRole("dialog")).toHaveCount(0, { timeout: 45_000 });
  await expectBalance(me.address, 80n * E18);

  await buyer.getByRole("tab", { name: "Your units" }).click();
  await advance(300); // the reservation starts a moment after it is made
  await buyer.getByLabel("Units to redeem").fill("2");
  await buyer.getByLabel("What you are asking for").fill("Run my batch tonight.");
  await buyer.getByRole("button", { name: "Redeem" }).click({ timeout: 45_000 });
  await confirmed(buyer, "Redeem units");
  await expect(buyer.getByText(/Due in/)).toBeVisible({ timeout: 45_000 });
  await advance(25 * 3_600);
  const minerBefore = await balance(miner.address);
  await buyer.getByRole("button", { name: "Claim refund" }).click({ timeout: 45_000 });
  await confirmed(buyer, "Claim refund");
  // The contract cannot see who is to blame for a missing delivery, so the bond goes back to the miner.
  await expectBalance(me.address, 100n * E18);
  expect(await balance(miner.address)).toBe(minerBefore + 2n * 15n * E18);
  await expect(buyer.getByText("Not delivered, refunded")).toBeVisible({ timeout: 45_000 });
  await buyer.context().close();
});
