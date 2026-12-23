/** `event` is COMMENT for a comment line, which miners send to keep a quiet connection open. */
export const COMMENT = ":";
export type SseEvent = { event: string | null; data: string };

/** Splits a byte stream into server-sent events. Unknown fields are ignored. */
export async function* parseSse(source: AsyncIterable<Uint8Array>, maxEventBytes = 16 * 1024 * 1024): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  let size = 0;
  for await (const chunk of source) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        if (data.length) yield { event, data: data.join("\n") };
        event = null;
        data = [];
        size = 0;
        continue;
      }
      if (line.startsWith(":")) {
        yield { event: COMMENT, data: "" };
        continue;
      }
      size += line.length;
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
    }
    if (size + buffer.length > maxEventBytes) throw new Error("Server-sent event is too large");
  }
  if (data.length) yield { event, data: data.join("\n") };
}

export const formatSse = (e: { event?: string | null; data: string }): string => e.event === COMMENT ? ": waiting\n\n" : `${e.event ? `event: ${e.event}\n` : ""}data: ${e.data}\n\n`;
