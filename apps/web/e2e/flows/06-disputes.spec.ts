import type { Page } from "@playwright/test";
import { advance, balance, chainTime, E18, expectBalance, newWallet, ownChain, read, rpc } from "../chain";
import { formatAmount } from "../../src/lib/format";
import { ask, closeChannel, demo, expect, openChannel, test, useWallet } from "../fixtures";

type Dispute = { status: number; verdict: number; deadline: bigint; executableAt: bigint; bond: bigint };
const dispute = (id: string) => read<Dispute>("DisputeManager", "disputeOf", [id]);
const status = async (id: string) => (await dispute(id)).status;
const AWAITING_RESPONSE = 1;
const VERDICT_PENDING = 4;
const RESOLVED = 5;

async function carryOut(page: Page, id: string) {
  await advance(Number((await dispute(id)).executableAt) - (await chainTime()) + 5);
  // The auditor also carries out finished verdicts, so whoever is first wins.
  await page.getByRole("button", { name: "Carry out the verdict" }).click({ timeout: 15_000 }).catch(() => undefined);
  await expect.poll(() => status(id), { timeout: 60_000 }).toBe(RESOLVED);
}

test("a stranger's bonded dispute about honest work is frivolous, and the bond goes to the miner", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const buyer = await newWallet();
  await useWallet(page, buyer);
  await openChannel(page, demo.miners.honest);
  await ask(page, "Tell me something.", 0);
  const work = await closeChannel(page);

  const bond = await read<bigint>("DisputeManager", "challengeBond");
  const stranger = await newWallet(400n, bond);
  const p2 = await (await browser.newContext()).newPage();
  await useWallet(p2, stranger);
  await p2.goto(`/disputes?work=${work}&turn=0`);
  await expect(p2.getByText(`Bond: ${formatAmount(bond)} `)).toBeVisible({ timeout: 45_000 });
  await p2.getByRole("button", { name: "Post bond and open" }).click();
  await expect(p2).toHaveURL(/\/disputes\/0x/, { timeout: 45_000 });
  const id = p2.url().split("/").pop()!;
  await expectBalance(stranger.address, 400n * E18);
  // The miner answers by itself, then the auditor re-runs the turn and rules.
  await expect.poll(() => status(id), { timeout: 90_000 }).toBe(VERDICT_PENDING);
  await expect(p2.getByText(/Frivolous/).first()).toBeVisible({ timeout: 45_000 });
  if (ownChain) return void (await p2.context().close()); // the appeal window takes days, and real validators do not skip them
  await carryOut(p2, id);
  await expect(p2.getByText("Paid to the audit pool")).toBeVisible({ timeout: 45_000 });
  expect(await balance(stranger.address)).toBe(400n * E18);
  expect(await read<bigint>("MinerRegistry", "stakeOf", [demo.miners.honest])).toBeGreaterThan(0n);
  await p2.context().close();
});

/** Runs last: it takes the demo cheater out for good. Restart the demo to run it again. */
test("the cheating demo miner is caught by a sampled audit, stays silent, loses its stake and is banned", async ({ page }) => {
  test.setTimeout(300_000);
  const cheater = demo.miners.cheater;
  test.skip(!cheater, "This stack has no cheating demo miner");
  test.skip((await read<number>("MinerRegistry", "stateOf", [cheater])) !== 1, "The cheating demo miner is already banned in this stack");
  const seen = (await (await page.request.get(`${demo.apiUrl}/v1/miners/${cheater}`)).json()) as { frozen: boolean };
  test.skip(seen.frozen, "The cheating demo miner is already caught in this stack");
  const buyer = await newWallet();
  await useWallet(page, buyer);
  await openChannel(page, cheater!);
  await ask(page, "What is two plus two?", 0);
  const work = await closeChannel(page);
  if (!ownChain) await rpc("anvil_setBalance", [cheater, "0x0"]); // without gas it cannot answer, which is how a miner falls silent
  const before = await balance(buyer.address);
  await page.goto(`/sessions/${work}`);
  await expect(page.getByText("Fail", { exact: true })).toBeVisible({ timeout: 120_000 }); // the auditor's report
  await page.getByRole("link", { name: /^0x/ }).and(page.locator('a[href^="/disputes/"]')).first().click();
  await expect(page).toHaveURL(/\/disputes\/0x/);
  const id = page.url().split("/").pop()!;
  if (ownChain) return; // caught and charged. The rest needs the clock moved
  const d = await dispute(id);
  expect(d.status).toBe(AWAITING_RESPONSE);
  await advance(Number(d.deadline) - (await chainTime()) + 5);
  await page.getByRole("button", { name: "Record the missed deadline" }).click({ timeout: 15_000 }).catch(() => undefined); // or the keeper did
  await expect.poll(() => status(id), { timeout: 60_000 }).toBe(VERDICT_PENDING);
  await expect(page.getByText("Fraud upheld").first()).toBeVisible({ timeout: 45_000 });
  await carryOut(page, id);
  expect(await read<bigint>("MinerRegistry", "stakeOf", [cheater])).toBe(0n);
  expect(await balance(buyer.address)).toBeGreaterThan(before);
  await page.goto(`/sessions/${work}`);
  await expect(page.getByText(/went back to the buyer/)).toBeVisible({ timeout: 45_000 });
  await page.goto(`/miners/${cheater}`);
  await expect(page.getByText("Banned").first()).toBeVisible({ timeout: 45_000 });
});
