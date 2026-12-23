import type { ChatMessage, ChatRequest, ToolCall } from "@infer/sdk";

/** The agent asked for something a text model behind this proxy cannot do. */
export class BadRequest extends Error {}
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown, name: string): Obj => {
  if (!isObj(v)) throw new BadRequest(`${name} must be an object`);
  return v;
};
const list = (v: unknown, name: string): unknown[] => {
  if (!Array.isArray(v)) throw new BadRequest(`${name} must be a list`);
  return v;
};
const text = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new BadRequest(`${name} must be text`);
  return v;
};
const positive = (v: unknown, name: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new BadRequest(`${name} must be a positive whole number`);
  return v;
};
const number = (v: unknown, name: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new BadRequest(`${name} must be a number`);
  return v;
};
/** Tool arguments arrive as model text. When they are not a JSON object the agent still gets them, and its own check fails. */
export function toolInput(raw: string): Obj {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    if (isObj(v)) return v;
  } catch {
    // Handled below.
  }
  return { invalid_arguments: raw };
}
const compact = <T extends Obj>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const fn = (name: string, description: unknown, parameters: unknown) => ({
  type: "function", function: compact({ name, description: typeof description === "string" ? description : undefined, parameters: isObj(parameters) ? parameters : { type: "object", properties: {} } }),
});

/** Joins text parts. Images and files would be lost silently, so they are refused instead. */
function parts(content: unknown, name: string, textTypes: readonly string[]): string {
  if (typeof content === "string") return content;
  return list(content, name).map((p, i) => {
    const part = obj(p, `${name}[${i}]`);
    if (textTypes.includes(String(part.type))) return text(part.text, `${name}[${i}].text`);
    throw new BadRequest(`${name}[${i}]: this model reads text only, not "${String(part.type)}"`);
  }).join("\n");
}

// --- OpenAI chat completions -----------------------------------------------------------------------------------------
export function fromChat(body: unknown): ChatRequest {
  const b = obj(body, "body");
  if (list(b.messages, "messages").length === 0) throw new BadRequest("messages must not be empty");
  if (b.n !== undefined && b.n !== null && b.n !== 1) throw new BadRequest("Only one choice per request is possible");
  const max = positive(b.max_completion_tokens ?? b.max_tokens, "max_tokens");
  const messages = (b.messages as unknown[]).map((m, i): ChatMessage => {
    const o = obj(m, `messages[${i}]`);
    const role = text(o.role, `messages[${i}].role`);
    return compact({
      role: role === "developer" ? "system" : role, content: o.content == null ? "" : parts(o.content, `messages[${i}].content`, ["text"]),
      tool_calls: Array.isArray(o.tool_calls) && o.tool_calls.length > 0 ? (o.tool_calls as ToolCall[]) : undefined, tool_call_id: typeof o.tool_call_id === "string" ? o.tool_call_id : undefined,
    });
  });
  const tools = Array.isArray(b.tools) ? b.tools.filter((t) => isObj(t) && t.type === "function") : [];
  return compact({
    messages, max_tokens: max, temperature: number(b.temperature, "temperature"), top_p: number(b.top_p, "top_p"), seed: Number.isSafeInteger(b.seed) ? (b.seed as number) : undefined,
    stop: b.stop ?? undefined, stream: b.stream === true, ...(tools.length > 0 ? { tools, tool_choice: b.tool_choice ?? undefined } : {}),
  }) as ChatRequest;
}

// --- Anthropic messages ----------------------------------------------------------------------------------------------
export function fromAnthropic(body: unknown): ChatRequest {
  const b = obj(body, "body");
  const messages: ChatMessage[] = [];
  if (b.system !== undefined) {
    const s = parts(b.system, "system", ["text"]);
    if (s) messages.push({ role: "system", content: s });
  }
  list(b.messages, "messages").forEach((m, i) => {
    const o = obj(m, `messages[${i}]`);
    const at = `messages[${i}].content`;
    if (o.role !== "user" && o.role !== "assistant" && o.role !== "system") throw new BadRequest(`messages[${i}].role is not known`);
    if (typeof o.content === "string") return void messages.push({ role: o.role, content: o.content });
    const texts: string[] = [];
    const calls: ToolCall[] = [];
    list(o.content, at).forEach((x, j) => {
      const c = obj(x, `${at}[${j}]`);
      if (c.type === "text") texts.push(text(c.text, `${at}[${j}].text`));
      else if (c.type === "tool_use") calls.push({ id: text(c.id, `${at}[${j}].id`), type: "function", function: { name: text(c.name, `${at}[${j}].name`), arguments: JSON.stringify(c.input ?? {}) } });
      else if (c.type === "tool_result") {
        const out = c.content === undefined ? "" : parts(c.content, `${at}[${j}].content`, ["text"]);
        messages.push({ role: "tool", tool_call_id: text(c.tool_use_id, `${at}[${j}].tool_use_id`), content: c.is_error === true ? `[tool error] ${out}` : out });
      } else if (c.type !== "thinking" && c.type !== "redacted_thinking") throw new BadRequest(`${at}[${j}]: this model reads text only, not "${String(c.type)}"`);
    });
    if (calls.length > 0) messages.push({ role: "assistant", content: texts.join("\n"), tool_calls: calls });
    else if (texts.length > 0) messages.push({ role: o.role, content: texts.join("\n") });
  });
  if (messages.length === 0) throw new BadRequest("messages must not be empty");
  const tools = Array.isArray(b.tools) ? b.tools.filter((t): t is Obj => isObj(t) && typeof t.name === "string" && isObj(t.input_schema)).map((t) => fn(t.name as string, t.description, t.input_schema)) : [];
  const choice = isObj(b.tool_choice) ? b.tool_choice : null;
  const toolChoice = choice === null ? undefined : choice.type === "any" ? "required" : choice.type === "none" ? "none" : choice.type === "tool" ? { type: "function", function: { name: choice.name } } : "auto";
  return compact({
    messages, max_tokens: positive(b.max_tokens, "max_tokens"), temperature: number(b.temperature, "temperature"), top_p: number(b.top_p, "top_p"),
    stop: Array.isArray(b.stop_sequences) && b.stop_sequences.length > 0 ? b.stop_sequences : undefined, stream: b.stream === true,
    ...(tools.length > 0 ? { tools, tool_choice: toolChoice } : {}),
  }) as ChatRequest;
}
export const anthropicStop = (finish: string): string => ({ length: "max_tokens", tool_calls: "tool_use" })[finish] ?? "end_turn";

// --- OpenAI responses ------------------------------------------------------------------------------------------------
export type ResponsesRequest = { chat: ChatRequest; /** Names of free-text tools, sent to the model as functions with one `input` string. */ custom: Set<string> };
const OUTPUT = ["input_text", "output_text", "text", "refusal"];
export function fromResponses(body: unknown): ResponsesRequest {
  const b = obj(body, "body");
  if (b.previous_response_id) throw new BadRequest("previous_response_id is not available, because this proxy stores no conversations. Send the full input");
  const messages: ChatMessage[] = [];
  const custom = new Set<string>();
  if (typeof b.instructions === "string" && b.instructions) messages.push({ role: "system", content: b.instructions });
  const call = (id: string, name: string, args: string) => {
    const t: ToolCall = { id, type: "function", function: { name, arguments: args } };
    const prev = messages.at(-1);
    if (prev?.role === "assistant") prev.tool_calls = [...(prev.tool_calls ?? []), t];
    else messages.push({ role: "assistant", content: "", tool_calls: [t] });
  };
  if (typeof b.input === "string") messages.push({ role: "user", content: b.input });
  else list(b.input, "input").forEach((x, i) => {
    const o = obj(x, `input[${i}]`);
    const at = `input[${i}]`;
    const type = o.type ?? "message";
    if (type === "message") {
      const role = text(o.role, `${at}.role`);
      messages.push({ role: role === "developer" ? "system" : role, content: parts(o.content, `${at}.content`, OUTPUT) });
    } else if (type === "function_call") call(text(o.call_id, `${at}.call_id`), text(o.name, `${at}.name`), text(o.arguments, `${at}.arguments`));
    else if (type === "custom_tool_call") call(text(o.call_id, `${at}.call_id`), text(o.name, `${at}.name`), JSON.stringify({ input: text(o.input, `${at}.input`) }));
    else if (type === "function_call_output" || type === "custom_tool_call_output")
      messages.push({ role: "tool", tool_call_id: text(o.call_id, `${at}.call_id`), content: parts(o.output, `${at}.output`, OUTPUT) });
    else if (type !== "reasoning") throw new BadRequest(`${at}: "${String(type)}" is not supported`);
  });
  if (messages.length === 0) throw new BadRequest("input must not be empty");
  const tools: unknown[] = [];
  for (const t of Array.isArray(b.tools) ? b.tools : []) {
    if (!isObj(t) || typeof t.name !== "string") continue; // hosted tools such as web search have no name
    if (t.type === "function") tools.push(fn(t.name, t.description, t.parameters));
    else if (t.type === "custom") {
      custom.add(t.name);
      const format = isObj(t.format) && typeof t.format.definition === "string" ? `\nThe input must follow this grammar:\n${t.format.definition}` : "";
      tools.push(fn(t.name, `${typeof t.description === "string" ? t.description : ""}${format}`, { type: "object", properties: { input: { type: "string", description: "The complete input text" } }, required: ["input"] }));
    }
  }
  const tc = b.tool_choice;
  const toolChoice = typeof tc === "string" ? tc : isObj(tc) && typeof tc.name === "string" ? { type: "function", function: { name: tc.name } } : undefined;
  return {
    custom,
    chat: compact({
      messages, max_tokens: positive(b.max_output_tokens, "max_output_tokens"), temperature: number(b.temperature, "temperature"), top_p: number(b.top_p, "top_p"), stream: b.stream === true,
      ...(tools.length > 0 ? { tools, tool_choice: toolChoice } : {}),
    }) as ChatRequest,
  };
}
export function customInput(raw: string): string {
  const v = toolInput(raw).input;
  return typeof v === "string" ? v : raw;
}
