import { createServer } from "node:http";
import { encodeErrorResult, RawContractError, BaseError, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { abis, sha256Hex } from "@infer/protocol";
import { InferError, WebStorageChannelStore, MemoryChannelStore, decodeError, fetchEvidence, nextAuthNonce, readSse, type ChannelRecord } from "../src/index.js";

describe("decodeError", () => {
  const revert = (abi: any, errorName: string, args: unknown[]) => new RawContractError({ data: encodeErrorResult({ abi, errorName, args } as never) });
  it("explains custom errors from any contract, also when wrapped", () => {
    const e = revert(abis.SpendVault, "OverChannelCap", [15n * 10n ** 17n, 10n ** 18n]);
    expect(decodeError(e).message).toBe("The channel would hold 1.5 tokens, more than the limit of 1 per channel.");
    expect(decodeError(new BaseError("outer", { cause: e })).name).toBe("OverChannelCap");
  });
  it("has a sentence for every custom error of every contract", () => {
    let n = 0;
    for (const abi of Object.values(abis))
      for (const item of abi as readonly any[]) {
        if (item.type !== "error") continue;
        const args = item.inputs.map((i: any) => (i.type === "address" ? `0x${"11".repeat(20)}` : i.type.startsWith("bytes32") ? `0x${"22".repeat(32)}` : i.type.startsWith("bytes") ? "0x11" : i.type === "string" ? "x" : /^(uint|int)(8|16|32|48)$/.test(i.type) ? 1 : 1n));
        const d = decodeError(revert([item], item.name, args));
        expect(d.message, item.name).toMatch(/^[A-Z].*\.$/);
        expect(d.name).toBe(item.name);
        n++;
      }
    expect(n).toBeGreaterThan(100);
  });
  it("keeps SDK errors and unknown data readable", () => {
    expect(decodeError(new InferError("x", "Plain text"))).toMatchObject({ message: "Plain text", name: "x" });
    expect(decodeError(new RawContractError({ data: "0xdeadbeef" })).message).toBe("The contract refused the call (0xdeadbeef).");
    expect(decodeError("odd").message).toBe("odd");
  });
});

it("parses server-sent events split at any byte", async () => {
  const text = ': ping\r\n\r\ndata: {"a":"é😀"}\r\n\r\nevent: infer\ndata: one\ndata: two\n\ndata: [DONE]';
  const bytes = new TextEncoder().encode(text);
  for (const size of [1, 2, 3, 7, 1000]) {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
        c.close();
      },
    });
    const events = [];
    for await (const e of readSse(stream)) events.push(e);
    expect(events).toEqual([{ event: "message", data: '{"a":"é😀"}' }, { event: "infer", data: "one\ntwo" }, { event: "message", data: "[DONE]" }]);
  }
});

it("refuses evidence with the wrong hash or size", async () => {
  const data = new TextEncoder().encode("content");
  const s = createServer((_q, r) => r.end(data));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(s.address() as { port: number }).port}/`;
  expect(await fetchEvidence(url, sha256Hex(data))).toEqual(data);
  await expect(fetchEvidence(url, `0x${"00".repeat(32)}`)).rejects.toThrow(/does not match its hash/);
  await expect(fetchEvidence(url, sha256Hex(data), { maxBytes: 3 })).rejects.toThrow(/larger than allowed/);
  s.close();
});

it("nonces only go up", () => {
  let last = 0n;
  for (let i = 0; i < 1000; i++) {
    const n = nextAuthNonce();
    expect(n > last).toBe(true);
    last = n;
  }
  expect(nextAuthNonce(last + 10n ** 9n)).toBeGreaterThan(last + 10n ** 9n);
});

it("stores round-trip", async () => {
  const map = new Map<string, string>();
  const web = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), key: (i: number) => [...map.keys()][i] ?? null, get length() { return map.size; } };
  const record = { channelId: `0x${"ab".repeat(32)}` as Hex, version: 1 } as ChannelRecord;
  for (const store of [new MemoryChannelStore(), new WebStorageChannelStore(web)]) {
    await store.put(record);
    expect(await store.get(record.channelId.toUpperCase().replace("0X", "0x") as Hex)).toEqual(record);
    expect(await store.list()).toEqual([record]);
  }
});
