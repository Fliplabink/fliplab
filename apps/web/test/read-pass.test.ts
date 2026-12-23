import type { SignedMessage } from "@infer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { passHeaders } from "@/features/market/messages";
import { apiGet } from "@/lib/api";

afterEach(() => vi.unstubAllGlobals());

it("the history of a private room is asked for with the read pass in x-infer-auth", async () => {
  const pass: SignedMessage = {
    id: "", roomId: `0x${"11".repeat(32)}`, author: `0x${"22".repeat(20)}`, kind: "chat", body: { text: "join" }, nonce: "7", sentAt: 1_700_000_000, signature: `0x${"33".repeat(65)}`,
  };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"items":[],"nextCursor":null}'));
  vi.stubGlobal("fetch", fetch);
  await apiGet(`/v1/rooms/${pass.roomId}/messages`, { base: "http://market.example", headers: passHeaders(pass) });
  const sent = new Headers(fetch.mock.calls[0]![1].headers).get("x-infer-auth")!;
  // The way the marketplace reads the header.
  expect(JSON.parse(Buffer.from(sent, "base64").toString("utf8"))).toEqual(pass);
});
