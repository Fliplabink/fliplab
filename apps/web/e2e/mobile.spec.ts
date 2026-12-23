import { newWallet } from "./chain";
import { ask, closeChannel, demo, expect, openChannel, test, useWallet } from "./fixtures";

test("the main path works on this browser: open a channel, chat, close", async ({ page }) => {
  await useWallet(page, await newWallet());
  await openChannel(page, demo.miners.honest);
  await ask(page, "Hello.", 0);
  await closeChannel(page);
});

test("the folded part of the menu opens", async ({ page, isMobile }) => {
  await page.goto("/app");
  if (isMobile) await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("link", { name: "Compute units", exact: true })).toBeHidden();
  await page.getByText("More", { exact: true }).last().click();
  await page.getByRole("link", { name: "Compute units", exact: true }).click();
  await expect(page).toHaveURL(/\/units$/);
});

test("menu opens, leads somewhere and closes", async ({ page, isMobile }) => {
  test.skip(!isMobile, "The menu button is for narrow screens");
  await page.goto("/app");
  await page.getByRole("button", { name: "Menu" }).click();
  await page.getByRole("link", { name: "Miners", exact: true }).click();
  await expect(page).toHaveURL(/\/miners$/);
  await expect(page.getByRole("heading", { level: 1, name: "Miners" })).toBeVisible();
});

test("wide tables scroll inside their own box", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  for (const route of ["/miners", "/inference", "/miner", "/stake", "/rewards", "/units", "/swap", "/bridge", "/deals", "/disputes", "/market"]) {
    await page.goto(route);
    await expect(page.locator("h1")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), route).toBeLessThanOrEqual(0);
  }
});
