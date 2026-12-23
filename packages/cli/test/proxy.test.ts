import { InferError, type ChatRequest, type TurnOutcome } from "@infer/sdk";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { startProxy } from "../src/proxy.js";

type Script = { parts: string[]; toolCalls?: TurnOutcome["toolCalls"]; finishReason?: string; error?: Error };
let script: Script = { parts: [] };
let seen: ChatRequest[] = [];
let proxy: { url: string; close(): Promise<void> }, textOnly: typeof proxy;
const turn = async (r: ChatRequest, o?: { onChunk?: (c: any) => void }) => {
  seen.push(r);
  for (const p of script.parts) o?.onChunk?.({ choices: [{ index: 0, delta: { content: p }, finish_reason: null }] });
  if (script.error) throw script.error;
  return { content: script.parts.join(""), toolCalls: script.toolCalls ?? [], finishReason: script.finishReason ?? "stop", turn: { entry: { inputTokens: 11n, outputTokens: 4n } } } as unknown as TurnOutcome;
};
beforeAll(async () => {
  proxy = await startProxy({ token: "tok", modelId: "m1", turn });
  textOnly = await startProxy({ token: "tok", modelId: "m1", turn, toolCalls: false });
});
afterAll(async () => void (await Promise.all([proxy.close(), textOnly.close()])));
afterEach(() => { seen = []; });
const post = (path: string, body: unknown, base = proxy.url) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tok" }, body: JSON.stringify(body) });
const sse = async (r: Response) => (await r.text()).split("\n\n").filter(Boolean).map((b) => {
  const event = /^event: (.*)$/m.exec(b)?.[1], data = /^data: (.*)$/m.exec(b)?.[1];
  return { event, data: data === "[DONE]" ? data : JSON.parse(data!) };
});
const call = { id: "c1", type: "function" as const, function: { name: "ls", arguments: '{"path":"src"}' } };
const user = [{ role: "user", content: "x" }];

it("needs the token and a local host name", async () => {
  expect((await fetch(`${proxy.url}/v1/models`)).status).toBe(401);
  expect((await fetch(`${proxy.url}/v1/models`, { headers: { "x-api-key": "tok" } })).status).toBe(200);
  expect((await fetch(proxy.url, { method: "HEAD" })).status).toBe(200);
  const status = await new Promise((r) => httpRequest(`${proxy.url}/v1/models`, { headers: { host: "evil.example", authorization: "Bearer tok" } }, (x) => (x.resume(), r(x.statusCode))).end());
  expect(status).toBe(403);
  expect(seen).toHaveLength(0);
});
it("streams Anthropic events with text and tool use", async () => {
  script = { parts: ["He", "llo"], toolCalls: [call], finishReason: "tool_calls" };
  const e = await sse(await post("/v1/messages", { max_tokens: 9, stream: true, messages: user, tools: [{ name: "ls", input_schema: { type: "object" } }] }));
  expect(e.map((x) => x.event)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect(e.every((x) => x.event === x.data.type)).toBe(true);
  expect(e[5]!.data).toMatchObject({ index: 1, content_block: { type: "tool_use", id: "c1", name: "ls", input: {} } });
  expect(JSON.parse(e[6]!.data.delta.partial_json)).toEqual({ path: "src" });
  expect(e[8]!.data).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { input_tokens: 11, output_tokens: 4 } });
});
it("streams chat chunks and answers plain requests", async () => {
  script = { parts: ["Hi"], toolCalls: [call], finishReason: "tool_calls" };
  const e = await sse(await post("/v1/chat/completions", { stream: true, stream_options: { include_usage: true }, messages: user, tools: [{ type: "function", function: { name: "ls" } }] }));
  expect(e.at(-1)!.data).toBe("[DONE]");
  expect(e.at(-2)!.data).toMatchObject({ choices: [], usage: { total_tokens: 15 } });
  expect(e.map((x) => x.data.choices?.[0]?.delta?.tool_calls?.[0]).filter(Boolean)).toEqual([{ index: 0, ...call }]);
  const plain = (await (await post("/v1/chat/completions", { messages: user })).json()) as any;
  expect(plain.choices[0]).toMatchObject({ finish_reason: "tool_calls", message: { content: "Hi", tool_calls: [call] } });
});
it("streams responses events, custom tools and cut answers", async () => {
  script = { parts: ["ok"], toolCalls: [call, { id: "c2", type: "function", function: { name: "apply_patch", arguments: '{"input":"*** Begin"}' } }], finishReason: "tool_calls" };
  const e = await sse(await post("/v1/responses", { stream: true, input: "x", tools: [{ type: "function", name: "ls" }, { type: "custom", name: "apply_patch" }] }));
  expect(e.map((x) => x.event)).toEqual([
    "response.created", "response.in_progress", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done",
    "response.output_item.added", "response.function_call_arguments.delta", "response.function_call_arguments.done", "response.output_item.done",
    "response.output_item.added", "response.custom_tool_call_input.delta", "response.custom_tool_call_input.done", "response.output_item.done", "response.completed",
  ]);
  expect(e.at(-1)!.data.response).toMatchObject({ status: "completed", usage: { total_tokens: 15 }, output: [{ type: "message" }, { type: "function_call", call_id: "c1", arguments: '{"path":"src"}' }, { type: "custom_tool_call", call_id: "c2", input: "*** Begin" }] });
  script = { parts: ["cut"], finishReason: "length" };
  expect((await sse(await post("/v1/responses", { stream: true, input: "x" }))).at(-1)!.event).toBe("response.incomplete");
});
it("reports problems in the format of each API and never passes on tool calls of a refused turn", async () => {
  script = { parts: [], error: new InferError("budget_reached", "The budget is used up") };
  const a = await post("/v1/messages", { max_tokens: 9, stream: true, messages: user });
  expect([a.status, a.headers.get("x-should-retry")]).toEqual([402, "false"]);
  expect(await a.json()).toEqual({ type: "error", error: { type: "billing_error", message: "The budget is used up" } });
  expect(await (await post("/v1/responses", { input: "x" })).json()).toMatchObject({ error: { message: "The budget is used up" } });
  script = { parts: ["partial"], toolCalls: [call], error: new InferError("stopped", "wrong figures") };
  const e = await sse(await post("/v1/messages", { max_tokens: 9, stream: true, messages: user }));
  expect(e.at(-1)).toMatchObject({ event: "error", data: { error: { message: "wrong figures" } } });
  expect(JSON.stringify(e)).not.toContain("tool_use");
  expect((await sse(await post("/v1/responses", { stream: true, input: "x" }))).at(-1)!.event).toBe("response.failed");
  expect((await post("/v1/messages", { max_tokens: 9, messages: [{ role: "user", content: [{ type: "image" }] }] })).status).toBe(400);
  expect((await post("/v1/messages/count_tokens", {})).status).toBe(404);
});
it("leaves tools out for models that cannot call them", async () => {
  script = { parts: ["a"] };
  await post("/v1/chat/completions", { messages: user, tools: [{ type: "function", function: { name: "ls" } }], tool_choice: "auto" }, textOnly.url);
  expect(seen[0]).not.toHaveProperty("tools");
  expect(seen[0]).not.toHaveProperty("tool_choice");
});
