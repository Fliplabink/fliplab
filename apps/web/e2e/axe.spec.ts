import type { Page } from "@playwright/test";
import { newWallet } from "./chain";
import { ask, demo, expect, noAxeIssues, openChannel, openInference, test, useWallet } from "./fixtures";

/** pages.spec.ts checks each route as it loads. This file checks what only appears after a click: tabs, dialogs, errors, answers. */
const settled = (page: Page) => page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);

test("every tab panel", async ({ page }) => {
  await useWallet(page, await newWallet());
  for (const route of ["/stake", "/units", "/disputes", "/market"]) {
    await page.goto(route);
    await expect(page.getByRole("tab").first()).toBeVisible();
    for (const tab of await page.getByRole("tab").all()) {
      await tab.click();
      await expect(page.getByRole("tabpanel").first()).toBeVisible();
      await settled(page);
      await noAxeIssues(page, `${route}, tab ${await tab.innerText()}`);
    }
  }
});

test("dialogs", async ({ page }) => {
  await page.goto("/app");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await noAxeIssues(page, "connect dialog");
  await useWallet(page, await newWallet());
  await page.goto("/app");
  await page.getByRole("button", { name: /^Wallet .*0x/ }).click();
  await expect(page.getByRole("dialog", { name: "Wallet" })).toBeVisible();
  await noAxeIssues(page, "wallet dialog");
  await page.goto("/rewards");
  await page.getByRole("button", { name: "Fund the reserve" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await noAxeIssues(page, "fund dialog");
  if (!demo.marketplaceUrl) return;
  await page.goto("/market");
  await page.getByRole("button", { name: "New room" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await noAxeIssues(page, "new room dialog");
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Jobs" }).click();
  await page.getByRole("button", { name: "Post a job" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await noAxeIssues(page, "post a job dialog");
});

test("menu sheet", async ({ page, isMobile }) => {
  test.skip(!isMobile, "The menu button is for narrow screens");
  await page.goto("/app");
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("link", { name: "Miners", exact: true })).toBeVisible();
  await noAxeIssues(page, "menu");
});

test("inference: one answer form, an open channel with an answer, and the API tab", async ({ page }) => {
  await useWallet(page, await newWallet());
  await openInference(page, demo.miners.honest);
  await page.getByRole("radio", { name: /Buy one answer/ }).check();
  await noAxeIssues(page, "one answer form");
  await openChannel(page, demo.miners.honest);
  await ask(page, "Hello.", 0);
  await noAxeIssues(page, "channel with an answer");
  await page.getByRole("tab", { name: "API" }).click();
  await settled(page);
  await noAxeIssues(page, "API tab");
});

test("form errors", async ({ page }) => {
  test.skip(!demo.faucetUrl, "The faucet is not part of this stack");
  await page.goto("/faucet");
  await page.getByLabel("Address").fill("0x12");
  await page.getByRole("button", { name: "Get test tokens" }).click();
  await expect(page.getByText(/0x and 40 more characters/)).toBeVisible();
  await noAxeIssues(page, "faucet error");
});
