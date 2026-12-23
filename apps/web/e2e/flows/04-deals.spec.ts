import { hashlockOf } from "@infer/protocol";
import { advance, E18, newWallet, expectBalance } from "../chain";
import { confirmed, demo, expect, test, useWallet } from "../fixtures";

async function lock(page: import("@playwright/test").Page, to: string, amount: string) {
  await page.getByRole("button", { name: "Make a secret in this browser" }).click();
  const secret = (await page.getByTestId("preimage").innerText()) as `0x${string}`;
  await page.getByLabel("I have saved the secret").check();
  await page.getByLabel("Receiver").fill(to);
  await page.getByLabel(/^Amount/).fill(amount);
  await page.getByRole("button", { name: "Lock tokens" }).click();
  await expect(page.getByText("Tokens locked")).toBeVisible({ timeout: 45_000 });
  return secret;
}

test("hash-locked deal: lock, then the receiver claims with the secret", async ({ page, browser }) => {
  const [a, b] = [await newWallet(), await newWallet(0n)];
  await useWallet(page, a);
  await page.goto("/deals");
  const secret = await lock(page, b.address, "40");
  const other = await (await browser.newContext()).newPage();
  await useWallet(other, b);
  await other.goto("/deals");
  await other.getByRole("button", { name: "Claim", exact: true }).click({ timeout: 45_000 });
  const dialog = other.getByRole("dialog");
  await dialog.getByLabel("Secret").fill(`0x${"00".repeat(32)}`);
  await expect(dialog.getByText("This secret does not match the deal's hash.")).toBeVisible();
  await dialog.getByLabel("Secret").fill(secret);
  await dialog.getByRole("button", { name: "Claim" }).click();
  await expect(other.getByText("Claimed").first()).toBeVisible({ timeout: 45_000 });
  await expectBalance(b.address, 40n * E18);
  await other.context().close();
});

test("hash-locked deal: nobody claims, and the sender is refunded after the deadline", async ({ page }) => {
  const [a, b] = [await newWallet(), await newWallet(0n)];
  await useWallet(page, a);
  await page.goto("/deals");
  await page.getByLabel("Refund opens after").selectOption("1");
  await lock(page, b.address, "25");
  await expectBalance(a.address, 975n * E18);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("cell", { name: "Locked" })).toBeVisible();
  await advance(3_700);
  await page.getByRole("button", { name: "Refund to sender" }).click({ timeout: 45_000 });
  await confirmed(page, "Refund deal");
  await expect(page.getByRole("cell", { name: "Refunded" })).toBeVisible({ timeout: 45_000 });
  await expectBalance(a.address, 1_000n * E18);
});

test("market: job, bid, accept, locked payment, done", async ({ page, browser }) => {
  test.skip(!demo.marketplaceUrl, "The marketplace service is not part of this stack");
  const [poster, worker] = [await newWallet(), await newWallet(0n)];
  const title = `Summarise a report ${Date.now()}`;
  await useWallet(page, poster);
  await page.goto("/market");
  await page.getByRole("tab", { name: "Jobs" }).click();
  await page.getByRole("button", { name: "Post a job" }).click();
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("What you need done").fill("Two pages, plain words.");
  await page.getByLabel(/^Budget/).fill("50");
  await page.getByRole("button", { name: "Sign and post job" }).click();
  await expect(page.getByRole("button", { name: title })).toBeVisible();

  const other = await (await browser.newContext()).newPage();
  await useWallet(other, worker);
  await other.goto("/market");
  await other.getByRole("tab", { name: "Jobs" }).click();
  await other.getByRole("button", { name: title }).click();
  await other.getByLabel(/^Your price/).fill("45");
  await other.getByLabel("How you would do it").fill("By tomorrow.");
  await other.getByRole("button", { name: "Sign and bid" }).click();
  await expect(other.getByText("By tomorrow.").first()).toBeVisible();

  await page.getByRole("button", { name: title }).click();
  await page.getByRole("button", { name: "Accept this bid" }).click();
  await page.getByRole("link", { name: "Lock the payment" }).click();
  await expect(page.getByLabel("Receiver")).toHaveValue(new RegExp(worker.address, "i"));
  await expect(page.getByLabel(/^Amount/)).toHaveValue("45");
  await page.getByRole("button", { name: "Make a secret in this browser" }).click();
  const secret = (await page.getByTestId("preimage").innerText()) as `0x${string}`;
  await page.getByLabel("I have saved the secret").check();
  await page.getByRole("button", { name: "Lock tokens" }).click();
  await expect(page.getByText("Tokens locked")).toBeVisible({ timeout: 45_000 });

  await other.goto("/deals");
  await other.getByRole("button", { name: "Claim", exact: true }).click({ timeout: 45_000 });
  await other.getByRole("dialog").getByLabel("Secret").fill(secret);
  await other.getByRole("dialog").getByRole("button", { name: "Claim" }).click();
  await expect(other.getByText("Claimed").first()).toBeVisible({ timeout: 45_000 });
  await expectBalance(worker.address, 45n * E18);

  const deals = (await (await page.request.get(`${demo.apiUrl}/v1/deals?account=${worker.address}`)).json()) as { items: { id: string; hashlock: string }[] };
  const deal = deals.items.find((d) => d.hashlock === hashlockOf(secret))!;
  await page.goto("/market");
  await page.getByRole("tab", { name: "Jobs" }).click();
  await page.getByRole("button", { name: title }).click();
  await page.getByLabel("Its id").fill(deal.id);
  await page.getByRole("button", { name: "Sign and mark as done" }).click();
  await expect(page.getByRole("dialog").getByText("Done", { exact: true })).toBeVisible();
  await other.context().close();
});

test("market: a signed message reaches the other side of a room live", async ({ page, browser }) => {
  test.skip(!demo.marketplaceUrl, "The marketplace service is not part of this stack");
  const [a, b] = [await newWallet(0n), await newWallet(0n)];
  const name = `Room ${Date.now()}`;
  await useWallet(page, a);
  await page.goto("/market");
  await page.getByRole("button", { name: "New room" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Sign and create" }).click();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const other = await (await browser.newContext()).newPage();
  await useWallet(other, b);
  await other.goto("/market");
  await other.getByRole("button", { name }).click();
  await expect(other.getByText("Live", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("Can you take a job today?");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await expect(other.getByRole("log").getByText("Can you take a job today?")).toBeVisible({ timeout: 5_000 });
  await other.context().close();
});

test("market: an offer in a room is taken with a lock and shows as taken", async ({ page, browser }) => {
  test.skip(!demo.marketplaceUrl, "The marketplace service is not part of this stack");
  const [seller, buyer] = [await newWallet(0n), await newWallet()];
  const name = `Offers ${Date.now()}`;
  await useWallet(page, seller);
  await page.goto("/market");
  await page.getByRole("button", { name: "New room" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Sign and create" }).click();
  await page.getByRole("button", { name: "Offer a deal" }).click();
  await page.getByLabel(/^You receive/).fill("7");
  await page.getByLabel("What the other side gets").fill("The key to the data set.");
  await page.getByRole("button", { name: "Make a secret in this browser" }).click();
  await page.getByLabel("I have saved the secret").check();
  await page.getByRole("button", { name: "Sign and post offer" }).click();
  await expect(page.getByText(/^Offer: wants 7 /)).toBeVisible();

  const other = await (await browser.newContext()).newPage();
  await useWallet(other, buyer);
  await other.goto("/market");
  await other.getByRole("button", { name }).click();
  await other.getByRole("link", { name: "Lock tokens for it" }).click();
  await expect(other.getByLabel(/^Amount/)).toHaveValue("7");
  await other.getByRole("button", { name: "Lock tokens" }).click();
  await expect(other.getByText("Tokens locked")).toBeVisible({ timeout: 45_000 });
  await expect.poll(async () => ((await (await other.request.get(`${demo.apiUrl}/v1/deals?sender=${buyer.address}`)).json()) as { items: unknown[] }).items.length, { timeout: 30_000 }).toBe(1);
  await other.goto("/market");
  await other.getByRole("button", { name }).click();
  await other.getByRole("button", { name: "I locked them" }).click();
  await expect(page.getByText("Taken", { exact: true })).toBeVisible();
  await other.context().close();
});

test("market: a private room opens for an invited wallet only", async ({ page, browser }) => {
  test.skip(!demo.marketplaceUrl, "The marketplace service is not part of this stack");
  const [host, guest] = [await newWallet(0n), await newWallet(0n)];
  const name = `Private ${Date.now()}`;
  await useWallet(page, host);
  await page.goto("/market");
  await page.getByRole("button", { name: "New room" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("checkbox", { name: /Private/ }).check();
  await page.getByRole("button", { name: "Sign and create" }).click();
  await page.getByRole("button", { name: "Sign to read it" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("For your eyes only.");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await expect(page.getByRole("log").getByText("For your eyes only.")).toBeVisible();

  const other = await (await browser.newContext()).newPage();
  await useWallet(other, guest);
  await other.goto("/market");
  await other.getByRole("button", { name }).click();
  await other.getByRole("button", { name: "Sign to read it" }).click();
  await expect(other.getByText("Only invited members can use this room")).toBeVisible();
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  await page.getByRole("dialog").getByLabel("Address").fill(guest.address);
  await page.getByRole("button", { name: "Sign and invite" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await other.reload();
  await other.getByRole("button", { name }).click();
  await other.getByRole("button", { name: "Sign to read it" }).click();
  await expect(other.getByRole("log").getByText("For your eyes only.")).toBeVisible();
  await other.context().close();
});
