/**
 * Anthropic Messages <-> OpenAI chat completions, both directions, including streams.
 *
 * Pure and import-free so that a client can run exactly the same translation as the gateway. This matters for payment:
 * RequestAuth.bodyHash covers the canonical JSON of the OpenAI-shaped request that reaches the miner. A client that posts
 * an Anthropic body with signed headers must therefore sign `anthropicToOpenAI(body)`. The same input always gives the
 * same output: no clock, no randomness, no environment.
 *
 * Rules worth knowing:
 *  - every number that is not a safe integer becomes a decimal string (canonical JSON has integers only), the same rule as
 *    `toWire` in @infer/protocol;
 *  - text blocks of one message are joined with "\n"; system blocks become one leading system message;
 *  - tool_result blocks become `tool` messages placed before the rest of that user message;
 *  - a tool result with is_error is prefixed with "[tool error] ";
 *  - thinking blocks in history, cache_control, metadata, top_k and thinking settings are left out;
 *  - images and server-side tools throw TranslateError, because leaving them out would change the question.
 */
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json | undefined };
export type JsonObject = { [k: string]: Json | undefined };

export class TranslateError extends Error {
  constructor(message: string, readonly path: string) {
    super(`${path}: ${message}`);
    this.name = "TranslateError";
  }
}

const isObj = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, path: string): string => {
  if (typeof v !== "string") throw new TranslateError("must be a string", path);
  return v;
};

/** Plain decimal text without exponent, e.g. 0.7 -> "0.7", 1e-7 -> "0.0000001". */
export function decimalString(n: number): string {
  if (!Number.isFinite(n)) throw new TranslateError("must be a finite number", "number");
  const s = String(n);
  if (!/e/i.test(s)) return s;
  const [mantissa = "0", exp = "0"] = s.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [int = "0", frac = ""] = mantissa.replace("-", "").split(".");
  const point = int.length + Number(exp);
  const digits = int + frac;
  const out =
    point <= 0 ? `0.${"0".repeat(-point)}${digits}` : point >= digits.length ? digits.padEnd(point, "0") : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${out}` : out;
}

function wire(v: Json): Json {
  if (typeof v === "number") return Number.isSafeInteger(v) ? (v === 0 ? 0 : v) : decimalString(v);
  if (Array.isArray(v)) return v.map(wire);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, wire(x as Json)]));
  return v;
}

function textOf(content: Json | undefined, path: string): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new TranslateError("must be a string or an array of blocks", path);
  const parts: string[] = [];
  content.forEach((b, i) => {
    const p = `${path}[${i}]`;
    if (!isObj(b)) throw new TranslateError("must be an object", p);
    if (b.type === "text") parts.push(str(b.text, `${p}.text`));
    else if (b.type === "document") parts.push(documentText(b, p));
    else throw new TranslateError(`content block type "${String(b.type)}" is not supported by these text models`, p);
  });
  return parts.join("\n");
}

function documentText(b: JsonObject, path: string): string {
  const src = b.source;
  if (!isObj(src) || src.type !== "text") throw new TranslateError("only plain text documents are supported", `${path}.source`);
  const title = typeof b.title === "string" ? `${b.title}\n` : "";
  return title + str(src.data, `${path}.source.data`);
}

function convertMessage(m: Json, path: string): JsonObject[] {
  if (!isObj(m)) throw new TranslateError("must be an object", path);
  const { role, content } = m;
  if (role === "system") return [{ role: "system", content: textOf(content, `${path}.content`) }];
  if (role !== "user" && role !== "assistant") throw new TranslateError('role must be "user" or "assistant"', `${path}.role`);
  if (typeof content === "string") return [{ role, content }];
  if (!Array.isArray(content)) throw new TranslateError("must be a string or an array of blocks", `${path}.content`);

  const out: JsonObject[] = [];
  const text: string[] = [];
  const calls: JsonObject[] = [];
  content.forEach((b, i) => {
    const p = `${path}.content[${i}]`;
    if (!isObj(b)) throw new TranslateError("must be an object", p);
    if (b.type === "text") text.push(str(b.text, `${p}.text`));
    else if (b.type === "document") text.push(documentText(b, p));
    else if (role === "assistant" && (b.type === "thinking" || b.type === "redacted_thinking")) return;
    else if (role === "assistant" && b.type === "tool_use") {
      calls.push({
        id: str(b.id, `${p}.id`),
        type: "function",
        function: { name: str(b.name, `${p}.name`), arguments: JSON.stringify(b.input ?? {}) },
      });
    } else if (role === "user" && b.type === "tool_result") {
      out.push({
        role: "tool",
        tool_call_id: str(b.tool_use_id, `${p}.tool_use_id`),
        content: (b.is_error === true ? "[tool error] " : "") + textOf(b.content, `${p}.content`),
      });
    } else throw new TranslateError(`content block type "${String(b.type)}" is not supported by these text models`, p);
  });
  if (role === "assistant") {
    if (calls.length) out.push({ role, content: text.join("\n"), tool_calls: calls });
    else if (text.length) out.push({ role, content: text.join("\n") });
  } else if (text.length || !out.length) out.push({ role, content: text.join("\n") });
  return out;
}

/** Anthropic Messages request -> the OpenAI chat request sent to the miner (and hashed for RequestAuth). */
export function anthropicToOpenAI(body: unknown): JsonObject {
  if (!isObj(body)) throw new TranslateError("must be a JSON object", "body");
  const out: JsonObject = { model: str(body.model, "model") };
  if (!Number.isInteger(body.max_tokens) || (body.max_tokens as number) < 1) throw new TranslateError("must be a positive integer", "max_tokens");
  out.max_tokens = body.max_tokens;
  if (!Array.isArray(body.messages) || !body.messages.length) throw new TranslateError("must be a non-empty array", "messages");
  const system = textOf(body.system, "system");
  out.messages = [
    ...(system ? [{ role: "system", content: system }] : []),
    ...body.messages.flatMap((m, i) => convertMessage(m, `messages[${i}]`)),
  ];
  for (const k of ["temperature", "top_p"] as const) {
    const v = body[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number") throw new TranslateError("must be a number", k);
    out[k] = v;
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences.map((s, i) => str(s, `stop_sequences[${i}]`));
  if (body.stream === true) out.stream = true;

  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t, i) => {
      const p = `tools[${i}]`;
      if (!isObj(t)) throw new TranslateError("must be an object", p);
      if (t.type !== undefined && t.type !== null && t.type !== "custom") throw new TranslateError(`server-side tool "${String(t.type)}" is not available`, p);
      if (!isObj(t.input_schema)) throw new TranslateError("must be an object", `${p}.input_schema`);
      const fn: JsonObject = { name: str(t.name, `${p}.name`), parameters: t.input_schema };
      if (typeof t.description === "string") fn.description = t.description;
      return { type: "function", function: fn };
    });
    const c = body.tool_choice;
    if (isObj(c)) {
      if (c.type === "auto") out.tool_choice = "auto";
      else if (c.type === "any") out.tool_choice = "required";
      else if (c.type === "none") out.tool_choice = "none";
      else if (c.type === "tool") out.tool_choice = { type: "function", function: { name: str(c.name, "tool_choice.name") } };
      else throw new TranslateError("unknown type", "tool_choice.type");
      if (c.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
    }
  }
  return wire(out) as JsonObject;
}

export type StopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal";
export function stopReason(finish: unknown): StopReason {
  if (finish === "length") return "max_tokens";
  if (finish === "tool_calls" || finish === "function_call") return "tool_use";
  if (finish === "content_filter") return "refusal";
  return "end_turn";
}

/** Tool arguments are model output and may be invalid JSON; the raw text is then kept under `_raw_arguments`. */
function parseArguments(text: string): JsonObject {
  if (!text.trim()) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (isObj(v)) return v;
  } catch {
    // kept as raw text below
  }
  return { _raw_arguments: text };
}
const messageId = (id: unknown) => `msg_${String(id ?? "").replace(/^chatcmpl-/, "").replace(/[^A-Za-z0-9_-]/g, "") || "0"}`;
const count = (v: unknown): number => (typeof v === "number" ? v : 0);

/** OpenAI chat completion -> Anthropic message. The miner's `infer` object is carried over unchanged. */
export function openAIToAnthropic(resp: unknown, requestedModel: string): JsonObject {
  if (!isObj(resp)) throw new TranslateError("must be a JSON object", "response");
  const choice = Array.isArray(resp.choices) ? resp.choices[0] : undefined;
  if (!isObj(choice) || !isObj(choice.message)) throw new TranslateError("has no message", "response.choices[0]");
  const { message } = choice;
  const content: JsonObject[] = [];
  if (typeof message.content === "string" && message.content) content.push({ type: "text", text: message.content });
  if (Array.isArray(message.tool_calls))
    message.tool_calls.forEach((c, i) => {
      if (!isObj(c) || !isObj(c.function)) throw new TranslateError("is malformed", `response.tool_calls[${i}]`);
      content.push({ type: "tool_use", id: str(c.id, "tool_call.id"), name: str(c.function.name, "tool_call.name"), input: parseArguments(String(c.function.arguments ?? "")) });
    });
  const usage = isObj(resp.usage) ? resp.usage : {};
  const out: JsonObject = {
    id: messageId(resp.id),
    type: "message",
    role: "assistant",
    model: typeof resp.model === "string" ? resp.model : requestedModel,
    content,
    stop_reason: stopReason(choice.finish_reason),
    stop_sequence: null,
    usage: { input_tokens: count(usage.prompt_tokens), output_tokens: count(usage.completion_tokens) },
  };
  if (resp.infer !== undefined) out.infer = resp.infer;
  return out;
}

export type AnthropicEvent = { event: string; data: JsonObject };

/**
 * OpenAI chunk stream -> Anthropic event sequence:
 * message_start, (content_block_start, content_block_delta*, content_block_stop)*, message_delta, [infer], message_stop.
 *
 * Input tokens are only known at the end, so message_start reports 0 and message_delta carries the real usage.
 * Anthropic blocks cannot overlap: the first block streams live, anything that arrives for another block while a tool
 * call is open is held and emitted as whole blocks at the end.
 */
export class AnthropicStream {
  private started = false;
  private ended = false;
  private next = 0;
  private open: null | { index: number; kind: "text" } | { index: number; kind: "tool"; tool: number } = null;
  private held = new Map<number, { id: string; name: string; args: string }>();
  private heldText = "";
  private seenTool = false;
  private finish: unknown = null;
  private usage: JsonObject | null = null;
  private infer: Json | undefined;

  constructor(private readonly requestedModel: string) {}

  /** The miner's result data. Its token counts are used when the stream carries no usage chunk. */
  setInfer(infer: Json): void {
    this.infer = infer;
  }

  push(chunk: unknown): AnthropicEvent[] {
    if (!isObj(chunk) || this.ended) return [];
    const out: AnthropicEvent[] = [];
    if (!this.started) out.push(this.start(chunk.id, chunk.model));
    if (isObj(chunk.usage)) this.usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!isObj(choice)) return out;
    const delta = isObj(choice.delta) ? choice.delta : {};
    if (typeof delta.content === "string" && delta.content) {
      if (this.open?.kind === "tool") this.heldText += delta.content;
      else {
        if (!this.open) out.push(this.openText());
        out.push(this.delta({ type: "text_delta", text: delta.content }));
      }
    }
    if (Array.isArray(delta.tool_calls)) for (const c of delta.tool_calls) if (isObj(c)) this.tool(c, out);
    if (choice.finish_reason) this.finish = choice.finish_reason;
    return out;
  }

  end(): AnthropicEvent[] {
    if (this.ended) return [];
    this.ended = true;
    const out: AnthropicEvent[] = [];
    if (!this.started) out.push(this.start(undefined, undefined));
    this.close(out);
    if (this.heldText) {
      out.push(this.openText(), this.delta({ type: "text_delta", text: this.heldText }));
      this.close(out);
    }
    for (const [, h] of [...this.held].sort((a, b) => a[0] - b[0])) {
      out.push(this.openTool(-1, h.id, h.name));
      if (h.args) out.push(this.delta({ type: "input_json_delta", partial_json: h.args }));
      this.close(out);
    }
    const turn = isObj(this.infer) && isObj(this.infer.turn) ? this.infer.turn : {};
    out.push({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: stopReason(this.finish), stop_sequence: null },
        usage: { input_tokens: count(this.usage?.prompt_tokens ?? turn.inputTokens), output_tokens: count(this.usage?.completion_tokens ?? turn.outputTokens) },
      },
    });
    if (this.infer !== undefined) out.push({ event: "infer", data: { type: "infer", ...(isObj(this.infer) ? this.infer : { value: this.infer }) } });
    out.push({ event: "message_stop", data: { type: "message_stop" } });
    return out;
  }

  private start(id: unknown, model: unknown): AnthropicEvent {
    this.started = true;
    return {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: messageId(id), type: "message", role: "assistant", model: typeof model === "string" ? model : this.requestedModel,
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    };
  }

  private tool(c: JsonObject, out: AnthropicEvent[]): void {
    const index = typeof c.index === "number" ? c.index : 0;
    const fn = isObj(c.function) ? c.function : {};
    const args = typeof fn.arguments === "string" ? fn.arguments : "";
    if (this.open?.kind === "tool" && this.open.tool === index) {
      if (args) out.push(this.delta({ type: "input_json_delta", partial_json: args }));
      return;
    }
    if (!this.seenTool && typeof c.id === "string" && typeof fn.name === "string") {
      this.seenTool = true;
      this.close(out);
      out.push(this.openTool(index, c.id, fn.name));
      if (args) out.push(this.delta({ type: "input_json_delta", partial_json: args }));
      return;
    }
    const h = this.held.get(index) ?? { id: "", name: "", args: "" };
    if (typeof c.id === "string") h.id = c.id;
    if (typeof fn.name === "string") h.name += fn.name;
    h.args += args;
    this.held.set(index, h);
  }

  private openText(): AnthropicEvent {
    this.open = { index: this.next++, kind: "text" };
    return { event: "content_block_start", data: { type: "content_block_start", index: this.open.index, content_block: { type: "text", text: "" } } };
  }
  private openTool(tool: number, id: string, name: string): AnthropicEvent {
    this.open = { index: this.next++, kind: "tool", tool };
    return { event: "content_block_start", data: { type: "content_block_start", index: this.open.index, content_block: { type: "tool_use", id, name, input: {} } } };
  }
  private delta(delta: JsonObject): AnthropicEvent {
    return { event: "content_block_delta", data: { type: "content_block_delta", index: this.open?.index ?? 0, delta } };
  }
  private close(out: AnthropicEvent[]): void {
    if (this.open) out.push({ event: "content_block_stop", data: { type: "content_block_stop", index: this.open.index } });
    this.open = null;
  }
}

export const COUNT_METHOD = "utf8-bytes/4";
/** Rough token estimate from text length. Labelled as an estimate everywhere it is returned. */
export function estimateTokens(openAIRequest: JsonObject): number {
  let bytes = 0;
  const add = (v: Json | undefined): void => {
    if (typeof v === "string") for (const ch of v) bytes += ch.codePointAt(0)! < 0x80 ? 1 : ch.codePointAt(0)! < 0x800 ? 2 : ch.codePointAt(0)! < 0x10000 ? 3 : 4;
    else if (Array.isArray(v)) v.forEach(add);
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) (add(k), add(x));
  };
  if (Array.isArray(openAIRequest.messages)) for (const m of openAIRequest.messages) if (isObj(m)) (add(m.content), add(m.tool_calls));
  add(openAIRequest.tools);
  return Math.max(1, Math.ceil(bytes / 4));
}
