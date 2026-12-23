import type { Page, Request } from "@playwright/test";
import { expect, test } from "./fixtures";

/** The script of src/app/(app)/error.tsx. */
const errorScreen = /\/app\/(\(|%28)app(\)|%29)\/error-[^/]+\.js/;
type Gate = Window & { allow: number; ran: number; waiting: number; landed: boolean };

/**
 * React renders in small tasks. This runs them one by one: `allow` of them, then none until it is raised. The script of
 * the error screen is held back meanwhile, so it can land between any two tasks, which on a busy machine happens by chance.
 */
async function openWithScriptAfter(page: Page, route: string, tasks: number) {
  await page.addInitScript(() => {
    const w = window as unknown as Gate;
    const queue: (() => void)[] = [];
    Object.assign(w, { allow: 0, ran: 0, waiting: 0, landed: false });
    const step = () => {
      const next = w.ran < w.allow ? queue.shift() : undefined;
      w.waiting = queue.length;
      if (next) { w.ran += 1; next(); w.waiting = queue.length; }
    };
    setInterval(step, 1);
    // React's scheduler uses setImmediate where there is one.
    (window as unknown as { setImmediate: (f: () => void) => void }).setImmediate = (f) => { queue.push(f); w.waiting = queue.length; };
document.addEventListener("load", (e) => { if (e.target instanceof HTMLScriptElement && /app(\)|%29)\/error-/.test(e.target.src)) w.landed = true; }, true);
  });
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route(errorScreen, async (r) => { await held; await r.continue(); });
  const loading = new Set<Request>();
  page.on("request", (r) => { if (r.resourceType() === "script" && !errorScreen.test(r.url())) loading.add(r); });
  const ended = (r: Request) => { loading.delete(r); };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  await page.goto(route, { waitUntil: "commit" });
  await page.waitForFunction(() => (window as unknown as Gate).waiting > 0);
  await expect.poll(async () => { await page.waitForTimeout(100); return loading.size; }).toBe(0);
  await page.evaluate((n) => { (window as unknown as Gate).allow = n; }, tasks);
  await page.waitForTimeout(150);
  release();
  await page.waitForFunction(() => (window as unknown as Gate).landed);
  await page.evaluate(() => { (window as unknown as Gate).allow = Infinity; });
  await expect(page.locator("main h1")).toBeVisible();
  await page.waitForTimeout(300);
}

test("a script that lands while React is paused does not break hydration", async ({ context }) => {
  const broken: string[] = [];
  // React asks for the page again and again while the script is missing, so every other pause is the one that matters.
  for (let tasks = 1; tasks <= 12; tasks++) {
    const page = await context.newPage();
    page.on("pageerror", (e) => broken.push(`after ${tasks} tasks: ${e.message}`));
    await openWithScriptAfter(page, "/miners", tasks);
    await page.close();
  }
  expect(broken).toEqual([]);
});
