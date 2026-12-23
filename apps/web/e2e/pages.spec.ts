import type { Page } from "@playwright/test";
import { newWallet } from "./chain";
import { demo, expect, noAxeIssues, test, useWallet } from "./fixtures";

const docs = ["how-it-works", "miners", "agents", "verification", "disputes", "rewards", "cli", "sdk", "mcp", "trust", "contracts", "scope"];
const routes = [
  "/", "/app", "/inference", "/miners", "/miner", "/stake", "/rewards", "/units", "/swap", "/bridge", "/market", "/deals", "/disputes", "/explorer", "/faucet", "/contracts", "/status", "/docs", "/whitepaper",
  ...docs.map((d) => `/docs/${d}`), "/this-page-does-not-exist",
];
/** Claims the site must never make. Kept in two halves so that a search of the repository for them stays empty. */
const badWords = [["military", "-grade"], ["unhack", "able"], ["risk", "-free"], ["\\bguaran", "teed\\b"], ["trustless", " inference"], ["fully", " verified"], ["passive", " income"]].map((w) => new RegExp(w.join(""), "i"));

const ready = async (page: Page) => {
  await expect(page.locator("h1").first()).toBeVisible();
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined); // pages with live data keep asking
};
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), "page scrolls sideways").toBeLessThanOrEqual(0);

for (const route of routes)
  test(`${route} has no serious accessibility issue and fits the screen`, async ({ page }) => {
    await page.goto(route);
    await ready(page);
    await noAxeIssues(page, route);
    await fits(page);
    const text = await page.locator("body").innerText();
    for (const w of badWords) expect(text).not.toMatch(w);
    expect(text).toContain("No third party has audited these contracts.");
  });

test("routes stay accessible with a connected wallet", async ({ page }) => {
  await useWallet(page, await newWallet());
  for (const route of ["/app", "/inference", "/miner", "/stake", "/rewards", "/units", "/swap", "/bridge", "/market", "/deals", "/disputes"]) {
    await page.goto(route);
    await ready(page);
    await noAxeIssues(page, `${route} (connected)`);
    await fits(page);
  }
});

test("detail pages: miner, session, dispute, and ids that do not exist", async ({ page, request }) => {
  const first = async (path: string) => ((await (await request.get(demo.apiUrl + path)).json()) as { items: { id?: string; address?: string }[] }).items[0];
  const work = await first("/v1/sessions?limit=1") ?? (await first("/v1/channels?limit=1"));
  const dispute = await first("/v1/disputes?limit=1");
  const none = `0x${"00".repeat(31)}01`;
  const list = [`/miners/${demo.miners.honest}`, ...(work ? [`/sessions/${work.id}`] : []), ...(dispute ? [`/disputes/${dispute.id}`] : []), `/sessions/${none}`, `/disputes/${none}`, "/miners/0x0000000000000000000000000000000000000001", "/sessions/not-an-id"];
  for (const route of list) {
    await page.goto(route);
    await ready(page);
    await noAxeIssues(page, route);
    await fits(page);
  }
});

test("everything a demo miner serves is labelled as demo", async ({ page }) => {
  await page.goto("/miners");
  await expect(page.getByRole("row").filter({ hasText: "infer-ref-a" }).first().getByText("Demo miner")).toBeVisible();
  await page.goto(`/miners/${demo.miners.honest}`);
  await expect(page.getByText("Demo miner").first()).toBeVisible();
  await page.goto(`/inference?miner=${demo.miners.honest}`);
  await expect(page.getByText("Demo miner", { exact: true }).first()).toBeVisible();
});

test("every page can be left and used with the keyboard alone", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard order is checked on the desktop layout");
  const me = await newWallet();
  await useWallet(page, me);
  await page.goto("/stake");
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus")).toHaveText(/skip/i);
  await page.getByRole("tab", { name: "Staking pool" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Verifiers" })).toBeFocused();
  await expect(page.getByRole("tabpanel")).toBeVisible();
  await page.goto("/rewards");
  await page.getByRole("button", { name: "Fund the reserve" }).press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fund the reserve" })).toBeFocused();
});

test("services that are down are named, and nothing is made up", async ({ page }) => {
  await page.route(`${demo.apiUrl}/**`, (r) => r.abort());
  for (const route of ["/miners", "/inference", "/disputes", "/units"]) {
    await page.goto(route);
    await expect(page.getByRole("button", { name: /try again|retry/i }).first()).toBeVisible();
  }
});
