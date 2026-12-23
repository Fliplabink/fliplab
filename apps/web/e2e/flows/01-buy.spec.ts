import { newWallet, read } from "../chain";
import { ask, closeChannel, confirmed, demo, expect, openChannel, openInference, test, useWallet } from "../fixtures";

test("the whitepaper is linked from the landing page and can be downloaded", async ({ page, request }) => {
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: "Whitepaper" }).first().click();
  await expect(page).toHaveURL(/\/whitepaper$/);
  await expect(page.getByRole("heading", { name: "9. What exists and what is missing" })).toBeVisible();
  const pdf = await request.get((await page.getByRole("link", { name: /Download Whitepaper/ }).getAttribute("href"))!);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
});

test("landing page leads into the app, and a wallet connects", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /launch app/i }).first().click();
  await expect(page).toHaveURL(/\/app$/);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("button", { name: /Demo wallet/ }).click();
  const address = await page.evaluate(async () => localStorage.getItem("infer.demo-wallet.key"));
  expect(address).toMatch(/^0x[0-9a-f]{64}$/);
  await expect(page.locator("header").getByText(/0x[0-9a-fA-F]{4}…/)).toBeVisible();
});

test("one answer: pay, get served, proof on-chain, confirm, settle, split visible", async ({ page }) => {
  const me = await newWallet();
  await useWallet(page, me);
  await openInference(page, demo.miners.honest);
  await page.getByRole("radio", { name: /Buy one answer/ }).check();
  await page.getByLabel("Your message").fill("Say something short.");
  await page.getByRole("button", { name: "Pay and ask" }).click();
  await expect(page.getByRole("link", { name: "Confirm or dispute" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^(Recorded|In challenge|Audited: pass)/).first()).toBeVisible({ timeout: 45_000 });
  await page.getByRole("link", { name: "Confirm or dispute" }).click();
  await expect(page).toHaveURL(/\/sessions\/0x/);
  const id = page.url().split("/").pop()!;
  await page.getByRole("button", { name: "Confirm and settle" }).click();
  await expect(page.getByText("Paid by the buyer")).toBeVisible({ timeout: 45_000 });
  for (const part of ["Miner", "Verifiers", "Audit pool"]) await expect(page.locator("dt", { hasText: part }).first()).toBeVisible();
  await expect(page.getByText("Buyer and miner")).toBeVisible();
  const [, status] = await read<readonly [unknown, number]>("SessionEscrow", "sessionOf", [id]);
  expect(status).toBe(4); // Settled
});

test("channel: several turns, then a close signed by both sides", async ({ page }) => {
  const me = await newWallet();
  await useWallet(page, me);
  await openChannel(page, demo.miners.honest);
  await ask(page, "Hello there.", 0);
  await ask(page, "And one more thing.", 1);
  await ask(page, "Last question.", 2);
  await expect(page.getByText("Signed, not on-chain yet")).toHaveCount(3);
  const id = await closeChannel(page);
  await expect(page.getByText("Signed, not on-chain yet")).toHaveCount(0, { timeout: 45_000 });
  await expect(page.getByRole("link", { name: "Dispute this turn" })).toHaveCount(3);
  const c = await read<readonly unknown[]>("ComputeChannel", "channelOf", [id]);
  expect(c[6]).toBe(3); // Settled
  await page.goto(`/sessions/${id}`);
  await expect(page.getByText("Paid by the buyer")).toBeVisible();
  await page.getByRole("button", { name: "Download and check" }).click();
  await expect(page.getByText(/match/i).first()).toBeVisible();
});

test("channel survives a reload", async ({ page }) => {
  const me = await newWallet();
  await useWallet(page, me);
  await openChannel(page, demo.miners.honest);
  await ask(page, "First.", 0);
  await page.reload();
  await page.getByRole("button", { name: /Continue channel/ }).click();
  await expect(page.getByText("First.", { exact: true })).toBeVisible();
  await ask(page, "Second.", 1);
});

test("a session key pays from the vault within its limit, and is revoked", async ({ page }) => {
  const me = await newWallet();
  await useWallet(page, me);
  await openInference(page, demo.miners.honest);
  await page.getByRole("radio", { name: /A session key/ }).check();
  await page.getByRole("button", { name: "Make a session key" }).click();
  await page.getByLabel(/^Most it may spend/).fill("10");
  await page.getByRole("button", { name: "Put it in your vault" }).click();
  await confirmed(page, "vault");
  await page.getByRole("button", { name: "Allow it for 24 hours" }).click();
  await page.getByRole("button", { name: "Send gas money" }).click({ timeout: 45_000 });
  await expect(page.getByText("Can still spend")).toBeVisible();
  await page.getByLabel(/^Deposit/).fill("4");
  await page.getByRole("button", { name: "Open channel" }).click();
  await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 45_000 });
  const key = await page.evaluate(() => JSON.parse(sessionStorage.getItem("infer.session-key")!).key as `0x${string}`);
  const { privateKeyToAccount } = await import("viem/accounts");
  const address = privateKeyToAccount(key).address;
  expect(await read<bigint>("SpendVault", "remaining", [me.address, address])).toBe(6n * 10n ** 18n);
  await ask(page, "Hello.", 0);
  await closeChannel(page);
  await page.getByRole("button", { name: "Start another" }).click();
  await page.getByRole("button", { name: "End this key" }).click();
  await expect(page.getByRole("button", { name: "Make a session key" })).toBeVisible({ timeout: 45_000 });
  expect(await read<boolean>("SpendVault", "isDelegateActive", [me.address, address])).toBe(false);
});

test("API playground sends a raw request over the channel and signs a one-time curl command", async ({ page, request }) => {
  const me = await newWallet();
  await useWallet(page, me);
  await openChannel(page, demo.miners.honest);
  await page.getByRole("tab", { name: "API" }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByLabel("response", { exact: true })).toContainText("transcriptRoot", { timeout: 60_000 });
  await page.getByRole("button", { name: "Sign a curl command" }).click();
  const curl = await page.getByLabel("signed curl command", { exact: true }).innerText();
  const headers = Object.fromEntries([...curl.matchAll(/-H '([^:]+): ([^']*)'/g)].map((m) => [m[1]!, m[2]!]));
  const body = /-d '([\s\S]*)'$/.exec(curl.trim())![1]!;
  const url = /curl -N '([^']+)'/.exec(curl)![1]!;
  const res = await request.post(url, { headers, data: Buffer.from(body) });
  expect(res.status(), await res.text()).toBe(200);
});
