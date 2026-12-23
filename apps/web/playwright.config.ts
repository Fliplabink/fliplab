import { defineConfig, devices } from "@playwright/test";
import { demo } from "./e2e/env";

const all = process.env.E2E_ALL_BROWSERS === "1";
const desktop = { viewport: { width: 1440, height: 900 } };
/** Tests that only read or that make their own work. The files under e2e/flows change shared chain state and run once. */
const pages = /(pages|axe)\.spec\.ts/;

/** Runs against a demo stack that is already up (see e2e/env.ts). It starts nothing itself. */
export default defineConfig({
  testDir: "e2e",
  outputDir: process.env.E2E_OUTPUT_DIR ?? "test-results",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  // Every flow shares one chain and one clock, so they cannot overlap.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: process.env.E2E_WEB_URL ?? demo.webUrl, trace: "off", screenshot: "only-on-failure", video: "off", contextOptions: { reducedMotion: "reduce" } },
  projects: [
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"], ...desktop } },
    { name: "pixel-7", use: { ...devices["Pixel 7"] }, testMatch: [pages, /mobile\.spec\.ts/] },
    ...(all
      ? [
          { name: "iphone-14", use: { ...devices["iPhone 14"], viewport: { width: 390, height: 844 } }, testMatch: [pages, /mobile\.spec\.ts/] },
          { name: "desktop-firefox", use: { ...devices["Desktop Firefox"], ...desktop }, testMatch: [pages, /mobile\.spec\.ts/] },
          { name: "desktop-webkit", use: { ...devices["Desktop Safari"], ...desktop }, testMatch: [pages, /mobile\.spec\.ts/] },
        ]
      : []),
  ],
});
