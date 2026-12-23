import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { HttpStatusError, InferError, decodeError, type ToolCall, type TurnOutcome } from "@infer/sdk";
import type { RunTurn } from "./payer.js";
import { BadRequest, anthropicStop, customInput, fromAnthropic, fromChat, fromResponses, toolInput } from "./translate.js";

export type ProxyOptions = {
  /** Random secret the launched agent must send. Other programs on this machine cannot spend the budget without it. */
  token: string;
  modelId: string;
  turn: RunTurn;
  /** False when the model cannot call tools: tool definitions are then left out of requests. */
  toolCalls?: boolean;
  log?: (line: string) => void;
  pingMs?: number;
};
type Failure = { status: number; type: string; message: string };
const digest = (s: string) => createHash("sha256").update(s).digest();
const now = () => Math.floor(Date.now() / 1000);
const short = () => randomUUID().replaceAll("-", "");

function failure(e: unknown): Failure {
  if (e instanceof BadRequest) return { status: 400, type: "invalid_request_error", message: e.message };
  const message = decodeError(e).message;
  if (e instanceof HttpStatusError && (e.status === 429 || e.code === "turn_in_progress")) return { status: 429, type: "rate_limit_error", message };
  if (e instanceof HttpStatusError) return { status: e.status >= 400 && e.status < 500 ? 400 : 502, type: e.status < 500 ? "invalid_request_error" : "api_error", message: `The miner refused the request: ${message}` };
  if (e instanceof InferError && (e.code === "unreachable" || e.code === "timeout" || e.code === "stream_cut")) return { status: 502, type: "api_error", message };
  // Budget, wallet and accounting problems do not go away by sending the same request again.
  return { status: 402, type: "billing_error", message };
}

const retryable = (f: Failure) => String(f.status === 502 || f.status === 429);

/** Server-sent events that start with the first text, so earlier problems still get a normal error status. */
class Stream {
  private started = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly reply: FastifyReply, private readonly begin: (s: Stream) => void, private readonly ping: string, pingMs: number) {
    reply.hijack();
    this.timer = setInterval(() => {
      this.open();
      this.raw(this.ping);
    }, pingMs);
  }
  get isOpen(): boolean { return this.started; }
  open(): void {
    if (this.started) return;
    this.started = true;
    if (!this.reply.raw.destroyed) this.reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
    this.begin(this);
  }
  /** The agent may hang up. The turn still runs to its end, because the miner is owed for it. */
  raw(s: string): void {
    if (!this.reply.raw.destroyed && !this.reply.raw.writableEnded) this.reply.raw.write(s);
  }
  send(data: unknown, event?: string): void { this.raw(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`); }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
  end(): void {
    this.stop();
    if (!this.reply.raw.destroyed) this.reply.raw.end();
  }
  fail(f: Failure, body: object): void {
    this.stop();
    if (this.reply.raw.destroyed) return;
    this.reply.raw.writeHead(f.status, { "content-type": "application/json", "x-should-retry": retryable(f) });
    this.reply.raw.end(JSON.stringify(body));
  }
}

const openAiError = (f: Failure) => ({ error: { message: f.message, type: f.type, code: f.type, param: null } });
const anthropicError = (f: Failure) => ({ type: "error", error: { type: f.type, message: f.message } });

/** Local HTTP server that speaks the three request formats coding agents use and pays a miner for each turn. */
export function buildProxy(o: ProxyOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024, forceCloseConnections: true });
  const want = digest(o.token);
  const pingMs = o.pingMs ?? 10_000;
  const isAnthropic = (url: string) => url.startsWith("/v1/messages");

  app.addHook("onRequest", async (req, reply) => {
    // A web page can point its own host name at 127.0.0.1; its requests then carry that name.
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost") return reply.status(403).send({ error: { type: "forbidden", message: "Unknown host" } });
    if (req.method === "HEAD" && req.url === "/") return;
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const key = bearer ?? (typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "");
    if (!timingSafeEqual(digest(key), want)) {
      const f: Failure = { status: 401, type: "authentication_error", message: "This local proxy only serves the agent it was started for" };
      return reply.status(401).send(isAnthropic(req.url) ? anthropicError(f) : openAiError(f));
    }
  });
  app.setErrorHandler((e, req, reply) => {
    const status = (e as { statusCode?: number }).statusCode;
    const f = status && status < 500 ? { status, type: "invalid_request_error", message: (e as Error).message } : failure(e);
    o.log?.(f.message);
    void reply.status(f.status).header("x-should-retry", retryable(f)).send(isAnthropic(req.url) ? anthropicError(f) : openAiError(f));
  });
  app.setNotFoundHandler((req, reply) => {
    const f = { status: 404, type: "not_found_error", message: "This path is not available here" };
    void reply.status(404).send(isAnthropic(req.url) ? anthropicError(f) : openAiError(f));
  });

  const run: RunTurn = (request, opts) => {
    if (o.toolCalls !== false) return o.turn(request, opts);
    const { tools: _tools, tool_choice: _choice, ...rest } = request;
    return o.turn(rest as typeof request, opts);
  };
  const onText = (f: (t: string) => void) => ({ onChunk: (c: { choices: { delta?: { content?: string | null } }[] }) => {
    const t = c.choices?.[0]?.delta?.content;
    if (t) f(t);
  } });
  const usage = (r: TurnOutcome) => ({ input: Number(r.turn.entry.inputTokens), output: Number(r.turn.entry.outputTokens) });

  app.head("/", async (_req, reply) => reply.status(200).send());
  app.get("/v1/models", async (req) => {
    const created = now();
    return req.headers["anthropic-version"]
      ? { data: [{ type: "model", id: o.modelId, display_name: o.modelId, created_at: new Date(created * 1000).toISOString() }], has_more: false, first_id: o.modelId, last_id: o.modelId }
      : { object: "list", data: [{ id: o.modelId, object: "model", created, owned_by: "miner" }] };
  });

  // --- OpenAI chat completions ---------------------------------------------------------------------------------------
  app.post("/v1/chat/completions", async (req, reply) => {
    const request = fromChat(req.body);
    const includeUsage = (req.body as { stream_options?: { include_usage?: boolean } }).stream_options?.include_usage === true;
    const id = `chatcmpl-${short()}`, created = now();
    const usageOf = (r: TurnOutcome) => {
      const u = usage(r);
      return { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output };
    };
    if (!request.stream) {
      const r = await run(request);
      return {
        id, object: "chat.completion", created, model: o.modelId, usage: usageOf(r),
        choices: [{ index: 0, message: { role: "assistant", content: r.content || (r.toolCalls.length > 0 ? null : ""), ...(r.toolCalls.length > 0 ? { tool_calls: r.toolCalls } : {}) }, finish_reason: r.finishReason, logprobs: null }],
      };
    }
    const chunk = (delta: object, finish: string | null = null) => ({ id, object: "chat.completion.chunk", created, model: o.modelId, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }], ...(includeUsage ? { usage: null } : {}) });
    const s = new Stream(reply, (x) => x.send(chunk({ role: "assistant", content: "" })), ": ping\n\n", pingMs);
    try {
      const r = await run(request, onText((t) => (s.open(), s.send(chunk({ content: t })))));
      s.open();
      // Tool calls act on this machine, so they are only passed on once the whole turn was checked.
      r.toolCalls.forEach((t, index) => s.send(chunk({ tool_calls: [{ index, ...t }] })));
      s.send(chunk({}, r.finishReason));
      if (includeUsage) s.send({ ...chunk({}), choices: [], usage: usageOf(r) });
      s.raw("data: [DONE]\n\n");
      s.end();
    } catch (e) {
      const f = failure(e);
      o.log?.(f.message);
      if (!s.isOpen) return s.fail(f, openAiError(f));
      s.send(openAiError(f));
      s.end();
    }
  });

  // --- Anthropic messages --------------------------------------------------------------------------------------------
  app.post("/v1/messages", async (req, reply) => {
    const request = fromAnthropic(req.body);
    const id = `msg_${short()}`;
    const envelope = { id, type: "message", role: "assistant", model: o.modelId, stop_sequence: null };
    const usageOf = (r: TurnOutcome) => ({ input_tokens: usage(r).input, output_tokens: usage(r).output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    if (!request.stream) {
      const r = await run(request);
      const content = [
        ...(r.content || r.toolCalls.length === 0 ? [{ type: "text", text: r.content }] : []),
        ...r.toolCalls.map((t) => ({ type: "tool_use", id: t.id, name: t.function.name, input: toolInput(t.function.arguments) })),
      ];
      return { ...envelope, content, stop_reason: anthropicStop(r.finishReason), usage: usageOf(r) };
    }
    const event = (type: string, data: object = {}) => s.send({ type, ...data }, type);
    const s: Stream = new Stream(reply, () => event("message_start", {
      message: { ...envelope, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
    }), "event: ping\ndata: {\"type\": \"ping\"}\n\n", pingMs);
    let textOpen = false;
    try {
      const r = await run(request, onText((t) => {
        s.open();
        if (!textOpen) event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        textOpen = true;
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: t } });
      }));
      s.open();
      if (textOpen) event("content_block_stop", { index: 0 });
      r.toolCalls.forEach((t: ToolCall, i) => {
        const index = i + (textOpen ? 1 : 0);
        event("content_block_start", { index, content_block: { type: "tool_use", id: t.id, name: t.function.name, input: {} } });
        event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(toolInput(t.function.arguments)) } });
        event("content_block_stop", { index });
      });
      event("message_delta", { delta: { stop_reason: anthropicStop(r.finishReason), stop_sequence: null }, usage: usageOf(r) });
      event("message_stop");
      s.end();
    } catch (e) {
      const f = failure(e);
      o.log?.(f.message);
      if (!s.isOpen) return s.fail(f, anthropicError(f));
      s.send(anthropicError(f), "error");
      s.end();
    }
  });

  // --- OpenAI responses ----------------------------------------------------------------------------------------------
  app.post("/v1/responses", async (req, reply) => {
    const { chat, custom } = fromResponses(req.body);
    const id = `resp_${short()}`, created = now();
    const messageId = `msg_${short()}`;
    const base = { id, object: "response", created_at: created, model: o.modelId, error: null, incomplete_details: null, parallel_tool_calls: true, store: false, previous_response_id: null, metadata: {} };
    const messageItem = (t: string, status: string) => ({ id: messageId, type: "message", role: "assistant", status, content: status === "completed" ? [{ type: "output_text", text: t, annotations: [] }] : [] });
    const toolItem = (t: ToolCall) =>
      custom.has(t.function.name)
        ? { id: `ctc_${short()}`, type: "custom_tool_call", call_id: t.id, name: t.function.name, input: customInput(t.function.arguments), status: "completed" }
        : { id: `fc_${short()}`, type: "function_call", call_id: t.id, name: t.function.name, arguments: t.function.arguments || "{}", status: "completed" };
    const finished = (r: TurnOutcome, output: object[]) => {
      const u = usage(r), cut = r.finishReason === "length";
      return {
        ...base, status: cut ? "incomplete" : "completed", incomplete_details: cut ? { reason: "max_output_tokens" } : null, output,
        usage: { input_tokens: u.input, input_tokens_details: { cached_tokens: 0 }, output_tokens: u.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: u.input + u.output },
      };
    };
    if (!chat.stream) {
      const r = await run(chat);
      return finished(r, [...(r.content || r.toolCalls.length === 0 ? [messageItem(r.content, "completed")] : []), ...r.toolCalls.map(toolItem)]);
    }
    let seq = 0;
    const event = (type: string, data: object) => s.send({ type, sequence_number: seq++, ...data }, type);
    const s: Stream = new Stream(reply, () => {
      event("response.created", { response: { ...base, status: "in_progress", output: [] } });
      event("response.in_progress", { response: { ...base, status: "in_progress", output: [] } });
    }, ": ping\n\n", pingMs);
    let content = "", textOpen = false;
    try {
      const r = await run(chat, onText((t) => {
        s.open();
        if (!textOpen) {
          event("response.output_item.added", { output_index: 0, item: messageItem("", "in_progress") });
          event("response.content_part.added", { item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
        }
        textOpen = true;
        content += t;
        event("response.output_text.delta", { item_id: messageId, output_index: 0, content_index: 0, delta: t });
      }));
      s.open();
      const output: object[] = [];
      if (textOpen) {
        const item = messageItem(content, "completed");
        event("response.output_text.done", { item_id: messageId, output_index: 0, content_index: 0, text: content });
        event("response.content_part.done", { item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: content, annotations: [] } });
        event("response.output_item.done", { output_index: 0, item });
        output.push(item);
      }
      for (const t of r.toolCalls) {
        const item = toolItem(t), output_index = output.length;
        const [field, prefix] = "input" in item ? (["input", "response.custom_tool_call_input"] as const) : (["arguments", "response.function_call_arguments"] as const);
        const value = (item as Record<string, unknown>)[field];
        event("response.output_item.added", { output_index, item: { ...item, [field]: "", status: "in_progress" } });
        event(`${prefix}.delta`, { item_id: item.id, output_index, delta: value });
        event(`${prefix}.done`, { item_id: item.id, output_index, [field]: value });
        event("response.output_item.done", { output_index, item });
        output.push(item);
      }
      const response = finished(r, output);
      event(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response });
      s.end();
    } catch (e) {
      const f = failure(e);
      o.log?.(f.message);
      if (!s.isOpen) return s.fail(f, openAiError(f));
      event("response.failed", { response: { ...base, status: "failed", output: [], error: { code: f.type, message: f.message } } });
      s.end();
    }
  });
  return app;
}
/** Listens on 127.0.0.1 only. Returns the base URL. */
export async function startProxy(o: ProxyOptions, port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const app = buildProxy(o);
  const url = await app.listen({ host: "127.0.0.1", port });
  return { url, close: () => app.close() };
}
