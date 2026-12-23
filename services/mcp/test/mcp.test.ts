import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, DocIndex, loadEnv } from "../src/app.js";
import { excerpt } from "../src/docs.js";

const MINER = `0x${"a1".repeat(20)}`;
const HASH = `0x${"ab".repeat(32)}`;
const routes: Record<string, unknown> = {
  "/v1/models": { items: [{ modelId: "m1", modelHash: HASH, miners: 1, minPriceInPerM: "1", minPriceOutPerM: "2", contextLength: 10, toolCalls: true, demo: true, known: true }], nextCursor: null },
  "/v1/miners": { items: [{ address: MINER, state: "Active", suspended: false, demo: true, tier: "SOFT", models: [{ modelHash: HASH, modelId: "m1", priceInPerM: "1", priceOutPerM: "2" }] }], nextCursor: null },
  [`/v1/miners/${MINER}`]: { address: MINER, demo: true }, [`/v1/sessions/${HASH}`]: { id: HASH, status: "Settled" }, "/v1/stats": { minersActive: 1 },
};
let api: http.Server;
let app: FastifyInstance;
let client: Client;
let url: string;
beforeAll(async () => {
  api = http.createServer((req, res) => {
    const body = routes[new URL(req.url!, "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  app = await buildApp({ env: { API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, RATE_LIMIT_PER_MIN: 1000, SITE_URL: "https://site.example" }, docs: await DocIndex.load(fileURLToPath(new URL("./docs", import.meta.url))) });
  url = await app.listen({ host: "127.0.0.1", port: 0 });
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url)));
});
afterAll(async () => {
  await client.close();
  await app.close();
  api.close();
});
const call = async (name: string, args: object = {}) => {
  const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
  const text = (r.content as { text: string }[])[0]!.text;
  return { error: r.isError === true, text, json: () => JSON.parse(text) };
};

describe("mcp server", () => {
  it("offers exactly the six read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_miner", "get_network_stats", "get_prices", "get_session", "list_models", "search_docs"]);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
  it("answers from the api", async () => {
    expect((await call("list_models")).json().models).toHaveLength(1);
    expect((await call("get_prices", { model: "m1" })).json().models[0].miners).toEqual([{ miner: MINER, demo: true, tier: "SOFT", priceInPerM: "1", priceOutPerM: "2" }]);
    expect((await call("get_miner", { address: MINER })).json().demo).toBe(true);
    expect((await call("get_session", { id: HASH })).json().status).toBe("Settled");
    expect((await call("get_network_stats")).json()).toEqual({ minersActive: 1 });
  });
  it("reports failures as tool errors", async () => {
    expect(await call("get_prices", { model: "nope" })).toMatchObject({ error: true });
    expect(await call("get_miner", { address: `0x${"00".repeat(20)}` })).toMatchObject({ error: true, text: "Not found." });
    expect((await call("get_miner", { address: "../../admin" })).error).toBe(true);
  });
  it("searches the documentation", async () => {
    const r = (await call("search_docs", { query: "how do disputes work" })).json().results;
    expect(r[0]).toMatchObject({ title: "Trust model", section: "Disputes", url: "https://site.example/docs/trust#disputes" });
    expect(r[0].text).toContain("# not a heading");
    expect((await call("search_docs", { query: "install" })).json().results[0].url).toBe("https://site.example/docs");
    expect((await call("search_docs", { query: "zzzz" })).json().results).toEqual([]);
  });
  it("is stateless", async () => {
    expect((await fetch(`${url}/mcp`)).status).toBe(405);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });
});
it("cleans MDX and shortens long text", async () => {
  const idx = await DocIndex.load(fileURLToPath(new URL("./docs", import.meta.url)));
  expect(idx.sections.map((s) => s.text).join()).not.toMatch(/import|<Callout|\]\(/);
  expect((await DocIndex.load("/nonexistent")).sections).toEqual([]);
  expect(excerpt(`${"a ".repeat(500)}needle ${"b ".repeat(500)}`, "needle")).toMatch(/^\.\.\. .*needle.* \.\.\.$/);
});
it("validates its environment", () => {
  expect(() => loadEnv({})).toThrow(/API_URL/);
  expect(loadEnv({ API_URL: "http://a.example", PORT: "" }).PORT).toBe(4005);
});
