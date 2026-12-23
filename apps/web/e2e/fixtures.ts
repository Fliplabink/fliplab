import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { demo } from "./env";
import type { Wallet } from "./chain";

/** Loads the page as a browser that already has this wallet connected. Uses the demo-only wallet of local builds. */
export async function useWallet(page: Page, w: Pick<Wallet, "key">) {
  await page.addInitScript((key) => {
    localStorage.setItem("infer.demo-wallet.key", key);
    localStorage.setItem("infer.demo-wallet.connected", "1");
    localStorage.setItem("infer.wallet.recentConnectorId", '"demoWallet"');
  }, w.key);
}
/** For a contrast finding: the colours that were compared. */
const colours = (checks: { data?: { fgColor?: string; bgColor?: string; contrastRatio?: number } | null }[]) => checks.map(({ data: d }) => (d?.fgColor ? ` (${d.fgColor} on ${d.bgColor}, ${d.contrastRatio})` : "")).join("");
export async function noAxeIssues(page: Page, where: string) {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect.soft(bad.map((v) => `${where}: ${v.id}, ${v.nodes.map((n) => n.target.join(" ") + colours(n.any)).slice(0, 5).join(" | ")}`)).toEqual([]);
}
/** Waits for the confirmed line of the transaction status with this label. */
export const confirmed = (page: Page, label: string) => expect(page.getByRole("status").filter({ hasText: label }).filter({ hasText: /confirmed/i }).first()).toBeVisible({ timeout: 45_000 });

/** Page errors and failed policy checks fail the test that caused them. */
export const test = base.extend<{ watch: void }>({
  watch: [
    async ({ page, browserName }, use) => {
      const errors: string[] = [];
      // WebKit reports a request that a navigation cancels as a page error with this text. A real refusal would leave the page without data.
      page.on("pageerror", (e) => { if (!(browserName === "webkit" && /due to access control checks\.$/.test(e.message))) errors.push(e.message); });
      page.on("console", (m) => { if (m.type() === "error" && /Content Security Policy|Hydration/i.test(m.text())) errors.push(m.text()); });
      await use();
      expect(errors, "errors thrown by the page").toEqual([]);
    },
    { auto: true },
  ],
});
export { demo, expect };

export async function openInference(page: Page, miner?: string) {
  await page.goto(`/inference${miner ? `?miner=${miner}` : ""}`);
  await expect(page.getByRole("combobox", { name: "Miner" })).toBeVisible();
  if (miner) await expect(page.getByRole("combobox", { name: "Miner" })).toHaveValue(new RegExp(miner, "i"));
}
export async function openChannel(page: Page, miner: string, deposit = "5") {
  await openInference(page, miner);
  await page.getByLabel(/^Deposit/).fill(deposit);
  await page.getByRole("button", { name: "Open channel" }).click();
  await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 45_000 });
}
export async function ask(page: Page, text: string, turn: number) {
  await page.getByLabel("Your message").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: `Copy transcript root after turn ${turn}` })).toBeVisible({ timeout: 60_000 });
}
/** Closes the open channel together with the miner and returns its id. */
export async function closeChannel(page: Page): Promise<`0x${string}`> {
  const href = await page.getByRole("complementary", { name: "Setup" }).getByRole("link", { name: /0x/ }).first().getAttribute("href");
  await page.getByRole("button", { name: "Close and settle" }).click();
  await expect(page.getByText("This channel is closed.").first()).toBeVisible({ timeout: 60_000 });
  return href!.split("/").pop() as `0x${string}`;
}
