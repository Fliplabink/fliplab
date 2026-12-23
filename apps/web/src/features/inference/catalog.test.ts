import type { MinerSummary } from "@infer/protocol";
import { describe, expect, it } from "vitest";
import { parseRequest } from "./api-playground";
import { sessionQuote, type CatalogModel, type Offer } from "./catalog";
import { defaultSettings, toRequest } from "./channel-chat";

const offer = (priceIn: bigint, priceOut: bigint): Offer => ({ miner: {} as MinerSummary, priceIn, priceOut, fresh: true });
const model = (contextLength: number | null): CatalogModel => ({ modelHash: `0x${"12".repeat(32)}`, modelId: "m", contextLength, toolCalls: null, offers: [], demoOnly: false });
const request = toRequest([{ role: "user", content: "hi" }], { ...defaultSettings, maxTokens: 200 });

describe("sessionQuote", () => {
  it("covers the stated tokens at the dearer of the two rates, as miners demand", () => {
    const q = sessionQuote(model(4096), offer(2_000_000n, 8_000_000n), request);
    expect(q.tokens).toBeGreaterThan(200);
    expect(q.fee).toBe(BigInt(q.tokens) * 8n);
    expect(sessionQuote(model(4096), offer(8_000_000n, 2_000_000n), request).fee).toBe(q.fee);
  });
  it("never asks for more tokens than the model can hold", () => {
    expect(sessionQuote(model(100), offer(1n, 1n), request).tokens).toBe(100);
  });
  it("states no compute for a model whose size is unknown, and still has a fee the contract accepts", () => {
    const q = sessionQuote(model(null), offer(0n, 0n), request);
    expect(q.flops).toBe(0n);
    expect(q.fee).toBe(1n);
  });
});
describe("toRequest", () => {
  it("puts instructions first and leaves them out when blank", () => {
    expect(toRequest([{ role: "user", content: "a" }], { ...defaultSettings, system: " be brief " }).messages).toEqual([{ role: "system", content: "be brief" }, { role: "user", content: "a" }]);
    expect(toRequest([{ role: "user", content: "a" }], { ...defaultSettings, system: "  " }).messages).toHaveLength(1);
  });
});
describe("parseRequest", () => {
  it("accepts a chat request and names what is wrong otherwise", () => {
    expect(parseRequest('{"messages":[{"role":"user","content":"x"}]}').error).toBeNull();
    expect(parseRequest("{").error).toMatch(/valid JSON/);
    expect(parseRequest('{"messages":[]}').error).toMatch(/at least one message/);
    expect(parseRequest('{"messages":[{"content":"x"}]}').error).toMatch(/role/);
    expect(parseRequest("null").error).toMatch(/messages/);
  });
});
