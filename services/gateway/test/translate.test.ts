import { readFileSync } from "node:fs";
import { canonicalJson, toWire } from "@infer/protocol";
import { describe, expect, it } from "vitest";
import { anthropicToOpenAI, AnthropicStream, decimalString, estimateTokens, openAIToAnthropic, TranslateError } from "../src/translate.js";
import { CHUNKS, COMPLETION, INFER } from "./helpers.js";
import { anthropicEvent, anthropicMessage } from "./shapes.js";

const agentRequest = {
  model: "test-model", max_tokens: 512, temperature: 0.7, stream: true, metadata: { user_id: "x" }, thinking: { type: "enabled", budget_tokens: 1024 },
  system: [{ type: "text", text: "You are terse.", cache_control: { type: "ephemeral" } }, { type: "text", text: "Use tools." }],
  tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { scale: { type: "number", minimum: 0.5 } } } }],
  tool_choice: { type: "any", disable_parallel_tool_use: true }, stop_sequences: ["END"],
  messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "s" }, { type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a", f: 1.5 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "data" }] }, { type: "tool_result", tool_use_id: "t2", is_error: true, content: "bad" }, { type: "text", text: "go on" }] },
  ],
};

describe("request translation", () => {
  it("maps system, tools, tool_use and tool_result", () => {
    expect(anthropicToOpenAI(agentRequest)).toEqual({
      model: "test-model", max_tokens: 512, temperature: "0.7", stream: true, stop: ["END"], tool_choice: "required", parallel_tool_calls: false,
      tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { scale: { type: "number", minimum: "0.5" } } } } }],
      messages: [
        { role: "system", content: "You are terse.\nUse tools." }, { role: "user", content: "hi" },
        { role: "assistant", content: "ok", tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: '{"path":"a","f":1.5}' } }] },
        { role: "tool", tool_call_id: "t1", content: "data" }, { role: "tool", tool_call_id: "t2", content: "[tool error] bad" }, { role: "user", content: "go on" },
      ],
    });
  });
  it("is deterministic and already in wire form", () => {
    const a = anthropicToOpenAI(agentRequest);
    expect(canonicalJson(a)).toBe(canonicalJson(anthropicToOpenAI(structuredClone(agentRequest))));
    expect(toWire(a)).toEqual(a);
  });
  it("formats decimals like @infer/protocol", () => {
    for (const n of [0.1, 0.7, 1e-7, 1.25e-9, -0.5, 1e21, 1.5e300, 123456.789]) expect(decimalString(n)).toBe(toWire(n));
  });
  it("refuses what it cannot carry", () => {
    const bad = (over: object) => () => anthropicToOpenAI({ ...agentRequest, ...over });
    expect(bad({ messages: [{ role: "user", content: [{ type: "image", source: {} }] }] })).toThrow(TranslateError);
    expect(bad({ tools: [{ type: "web_search_20250305", name: "web_search" }] })).toThrow(/server-side/);
    expect(bad({ max_tokens: 0 })).toThrow(/max_tokens/);
    expect(bad({ messages: [] })).toThrow(/messages/);
    expect(bad({ model: undefined })).toThrow(/model/);
  });
  it("has no imports", () => {
    expect(readFileSync(new URL("../src/translate.ts", import.meta.url), "utf8")).not.toMatch(/^\s*import\s/m);
  });
  it("estimates tokens from text", () => {
    expect(estimateTokens({ messages: [{ role: "user", content: "a".repeat(400) }] })).toBe(100);
  });
});

describe("response translation", () => {
  it("maps text, tools, usage and stop reason", () => {
    const m = anthropicMessage.parse(openAIToAnthropic({
      ...COMPLETION, infer: INFER,
      choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "x", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: '{"a":1}' } }, { id: "d", type: "function", function: { name: "g", arguments: "{oops" } }] } }],
    }, "m"));
    expect(m).toMatchObject({ id: "msg_abc123", stop_reason: "tool_use", usage: { input_tokens: 9, output_tokens: 2 } });
    expect(m.content).toEqual([{ type: "text", text: "x" }, { type: "tool_use", id: "c", name: "f", input: { a: 1 } }, { type: "tool_use", id: "d", name: "g", input: { _raw_arguments: "{oops" } }]);
    expect(openAIToAnthropic({ ...COMPLETION, infer: INFER }, "m").infer).toEqual(INFER);
  });

  it("takes token counts from the miner's turn when there is no usage chunk", () => {
    const t = new AnthropicStream("m");
    t.push(CHUNKS[1]);
    t.setInfer({ turn: { inputTokens: 7, outputTokens: 3 } });
    expect(t.end().find((e) => e.event === "message_delta")!.data.usage).toEqual({ input_tokens: 7, output_tokens: 3 });
  });

  it("streams a valid event sequence even when tool calls interleave", () => {
    const t = new AnthropicStream("m");
    const events = CHUNKS.flatMap((c) => t.push(c));
    t.setInfer(INFER);
    events.push(...t.end());
    expect(t.end()).toEqual([]);
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop",
      "message_delta", "infer", "message_stop",
    ]);
    // Rebuild the message the way a client does.
    const blocks: { type: string; text?: string; json?: string; name?: string }[] = [];
    let open: number | null = null;
    for (const e of events) {
      if (e.event === "infer") continue;
      const d = anthropicEvent.parse(e.data);
      if (d.type === "content_block_start") {
        expect(open).toBeNull();
        expect(d.index).toBe(blocks.length);
        open = d.index;
        blocks.push({ type: d.content_block.type, text: "", json: "", name: "name" in d.content_block ? d.content_block.name : undefined });
      } else if (d.type === "content_block_delta") {
        expect(d.index).toBe(open);
        if (d.delta.type === "text_delta") blocks[d.index]!.text += d.delta.text;
        else blocks[d.index]!.json += d.delta.partial_json;
      } else if (d.type === "content_block_stop") open = null;
      else if (d.type === "message_delta") expect(e.data).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { input_tokens: 20, output_tokens: 15 } });
    }
    expect(blocks).toEqual([
      { type: "text", text: "Let me check.", json: "", name: undefined }, { type: "tool_use", text: "", json: '{"path":"a.txt"}', name: "read" }, { type: "tool_use", text: "", json: "{}", name: "list" },
    ]);
  });
});
