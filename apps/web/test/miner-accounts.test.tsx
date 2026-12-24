import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contractNames } from "@infer/config";
import { readKey } from "@/features/miner/key";

const owner = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const key = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const account = { address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", operator: key, state: 0, stake: 0n, stakeWaiting: false, waiting: 0n, withdrawableAt: 0, activeWork: 0n, frozen: false } as const;
const none = "0x0000000000000000000000000000000000000000" as const;

describe("mining key field", () => {
  it("takes an address and nothing else", () => {
    expect(readKey(` ${key} `, owner)).toEqual({ address: key });
    expect(readKey(key.toLowerCase(), owner).address).toBe(key);
    expect(readKey("", owner)).toEqual({ address: null });
    expect(readKey(key.replace("C51812", "c51812"), owner).error).toContain("typing mistake");
    expect(readKey(key.slice(0, -1), owner).error).toContain("40 characters");
    expect(readKey(none, owner).address).toBeNull();
    expect(readKey(owner.toLowerCase(), owner).error).toContain("must be a different one");
  });
  it("refuses private keys and recovery phrases without repeating them", () => {
    const secret = "ab".repeat(32);
    for (const text of [secret, `0x${secret}`, ` 0x${secret.toUpperCase()}\n`, `key=${secret}`, `${secret.slice(0, 32)} ${secret.slice(32)}`, `${"test ".repeat(11)}junk`]) {
      const k = readKey(text, owner);
      expect(k.secret).toBe(true);
      expect(k.address).toBeNull();
      expect(k.error).toContain("Never share it");
      expect(k.error).not.toContain(secret);
    }
  });
});

describe("miner accounts", () => {
  const deployment = (extra: object) => JSON.stringify({ chainId: 31337, startBlock: 0, deployedAt: 0, dealTokens: [], contracts: { ...Object.fromEntries(contractNames.map((n, i) => [n, `0x${(i + 1).toString(16).padStart(40, "0")}`])), ...extra } });
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/lib/tx", () => ({ useTx: () => ({ run: vi.fn(), reset: vi.fn(), busy: false, state: { phase: "idle" } }), TxStatus: () => null }));
    vi.doMock("@/lib/wallet", () => ({ useWallet: () => ({ address: owner, tokenBalance: 10n ** 24n, coinBalance: 10n ** 18n }), RequireWallet: ({ reason }: { reason: string }) => <p>{reason}</p> }));
    vi.doMock("@/lib/api", async (original) => ({ ...(await original<object>()), useApi: () => ({ data: undefined }) }));
    vi.doMock("@/features/shared/chain", async (original) => ({ ...(await original<object>()), useChainNow: () => 1_000, useRead: () => ({ data: 10n ** 20n }), usePages: (path: string | null) => ({ data: path?.includes("status=Open") ? [{ id: `0x${"1".repeat(64)}` }] : undefined }) }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.doUnmock("@/lib/tx"); vi.doUnmock("@/lib/wallet"); vi.doUnmock("@/lib/api"); vi.doUnmock("@/features/shared/chain"); });

  const card = async (patch: object) => {
    vi.stubEnv("NEXT_PUBLIC_DEPLOYMENT", deployment({ MinerAccounts: `0x${"9".repeat(40)}` }));
    const { AccountCard } = await import("@/features/miner/accounts");
    const html = renderToStaticMarkup(<AccountCard a={{ ...account, ...patch }} />);
    return { html, buttons: [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].filter((m) => !m[0].includes("disabled=\"\"")).map((m) => m[1]) };
  };
  it("offers what the contract allows in each state", async () => {
    const waiting = await card({ stakeWaiting: true, waiting: 5n * 10n ** 18n });
    expect(waiting.html).toContain("Waiting for the miner to start");
    expect(waiting.buttons).toEqual(expect.arrayContaining(["Take the stake back", "Replace mining key", "Stop the key now"]));
    expect(waiting.buttons).not.toContain("Pay out earnings");
    const empty = await card({ waiting: 3n });
    expect(empty.buttons).toEqual(expect.arrayContaining(["Pay out earnings", "Stop the key now"]));
    expect(empty.buttons.some((b) => /^Stake .* again$/.test(b!))).toBe(true);
    expect((await card({ operator: none })).buttons.some((b) => /again/.test(b!))).toBe(false);
    const active = await card({ state: 1, stake: 10n ** 18n, waiting: 10n ** 18n });
    expect(active.buttons).toEqual(expect.arrayContaining(["Pay out earnings", "Leave and take the stake back", "Stop the key now"]));
    expect(active.buttons).not.toContain("Withdraw stake");
    expect((await card({ state: 2, withdrawableAt: 2_000 })).buttons).not.toContain("Withdraw stake");
    expect((await card({ state: 2, withdrawableAt: 900 })).buttons).toContain("Withdraw stake");
    expect((await card({ state: 2, withdrawableAt: 1_001 })).buttons).toContain("Withdraw stake"); // the page's clock can be a little behind
    for (const open of [{ activeWork: 1n }, { frozen: true }]) {
      const { html, buttons } = await card({ state: 2, withdrawableAt: 900, ...open });
      expect(buttons).not.toContain("Withdraw stake");
      expect(html).toContain("Not yet");
      expect(buttons.includes("Give open channels back")).toBe("activeWork" in open);
    }
    const stopped = await card({ state: 1, operator: none });
    expect(stopped.html).toContain("nobody can answer a dispute");
    expect(stopped.buttons).toContain("Set a mining key");
    expect(stopped.buttons).not.toContain("Stop the key now");
  });
  it("leaves the page as it was where the contract does not exist", async () => {
    const page = async (extra: object) => {
      vi.resetModules();
      vi.stubEnv("NEXT_PUBLIC_DEPLOYMENT", deployment(extra));
      return renderToStaticMarkup(<>{(await import("@/features/miner/console")).MinerConsolePage()}</>);
    };
    expect(await page({})).toContain("which should be the miner&#x27;s own key");
    expect(await page({ MinerAccounts: `0x${"9".repeat(40)}` })).toContain("Stake from your main wallet");
  });
});
