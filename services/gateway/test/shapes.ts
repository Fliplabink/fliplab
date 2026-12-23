import { z } from "zod";
/** Shapes the public OpenAI and Anthropic clients read, taken from their published API references. Unknown keys are allowed. */
const usage = z.object({ prompt_tokens: z.number().int(), completion_tokens: z.number().int(), total_tokens: z.number().int() });
const toolCall = z.object({ id: z.string(), type: z.literal("function"), function: z.object({ name: z.string(), arguments: z.string() }) });
export const openAiCompletion = z.object({
  id: z.string(), object: z.literal("chat.completion"), created: z.number().int(), model: z.string(),
  choices: z.array(z.object({ index: z.number().int(), finish_reason: z.enum(["stop", "length", "tool_calls", "content_filter"]), message: z.object({ role: z.literal("assistant"), content: z.string().nullable(), tool_calls: z.array(toolCall).optional() }) })).min(1),
  usage,
});
export const openAiChunk = z.object({
  id: z.string(), object: z.literal("chat.completion.chunk"), created: z.number().int(), model: z.string(),
  choices: z.array(z.object({ index: z.number().int(), delta: z.object({}), finish_reason: z.string().nullable() })), usage: usage.nullish(),
});
export const openAiModels = z.object({ object: z.literal("list"), data: z.array(z.object({ id: z.string(), object: z.literal("model"), created: z.number().int(), owned_by: z.string() })) });
export const openAiError = z.object({ error: z.object({ message: z.string(), type: z.string(), param: z.string().nullable(), code: z.string().nullable() }) });

const block = z.discriminatedUnion("type", [z.object({ type: z.literal("text"), text: z.string() }), z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) })]);
const stop = z.enum(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal"]);
export const anthropicMessage = z.object({
  id: z.string().startsWith("msg_"), type: z.literal("message"), role: z.literal("assistant"), model: z.string(), content: z.array(block),
  stop_reason: stop.nullable(), stop_sequence: z.string().nullable(), usage: z.object({ input_tokens: z.number().int(), output_tokens: z.number().int() }),
});
export const anthropicError = z.object({ type: z.literal("error"), error: z.object({ type: z.string(), message: z.string() }) });
export const anthropicEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_start"), message: anthropicMessage }),
  z.object({ type: z.literal("content_block_start"), index: z.number().int(), content_block: block }),
  z.object({ type: z.literal("content_block_delta"), index: z.number().int(), delta: z.discriminatedUnion("type", [z.object({ type: z.literal("text_delta"), text: z.string() }), z.object({ type: z.literal("input_json_delta"), partial_json: z.string() })]) }),
  z.object({ type: z.literal("content_block_stop"), index: z.number().int() }),
  z.object({ type: z.literal("message_delta"), delta: z.object({ stop_reason: stop, stop_sequence: z.string().nullable() }), usage: z.object({ output_tokens: z.number().int() }) }),
  z.object({ type: z.literal("message_stop") }),
]);
