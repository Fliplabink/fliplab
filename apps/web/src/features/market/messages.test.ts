import type { SignedMessage } from "@infer/protocol";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/deployment", () => ({ getContracts: () => ({ HashlockEscrow: { address: `0x${"9a".repeat(20)}` } }), getDeployment: () => null, useContracts: () => null }));
const { checkMessage, signMessage } = await import("./messages");

// Well-known first and second accounts of the local test chain.
const wallet = createWalletClient({ account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"), chain: foundry, transport: http("http://127.0.0.1:1") });
const room = `0x${"ab".repeat(32)}` as const;

describe("market messages", () => {
  it("verify for the author who signed them, and for nobody else", async () => {
    const m = { id: "1", ...(await signMessage(wallet, "chat", { text: "hello" }, room)) } as SignedMessage;
    expect(await checkMessage(m, undefined)).toBe(true);
    expect(await checkMessage({ ...m, author: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }, undefined)).toBe(false);
  });
  it("stop verifying when the text, the room, the kind or the time is changed", async () => {
    const m = { id: "1", ...(await signMessage(wallet, "chat", { text: "hello" }, room)) } as SignedMessage;
    for (const change of [{ body: { text: "hullo" } }, { roomId: `0x${"cd".repeat(32)}` as const }, { kind: "report" as const }, { sentAt: m.sentAt + 1 }, { nonce: "1" }, { signature: "0x00" as const }])
      expect(await checkMessage({ ...m, ...change }, undefined)).toBe(false);
  });
  it("use a new, larger nonce each time", async () => {
    const all = await Promise.all([1, 2, 3].map((n) => signMessage(wallet, "chat", { text: String(n) }, room)));
    const n = all.map((m) => BigInt(m.nonce));
    expect(n[1]! > n[0]! && n[2]! > n[1]!).toBe(true);
  });
});
