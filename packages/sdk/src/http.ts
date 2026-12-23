import { HttpStatusError, InferError } from "./errors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type HttpOptions = { fetch?: FetchLike; signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> };

export const joinUrl = (base: string, path: string): string => `${base.replace(/\/+$/, "")}${path}`;

export async function request(url: string, init: RequestInit, o: HttpOptions = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 30_000);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(url, { ...init, signal, redirect: "error", headers: { ...(init.headers as Record<string, string>), ...o.headers } });
  } catch (e) {
    if (o.signal?.aborted) throw new InferError("aborted", "The request was stopped");
    if (timeout.aborted) throw new InferError("timeout", `No answer from ${new URL(url).host} in time`);
    throw new InferError("unreachable", `Could not reach ${new URL(url).host}`, e);
  }
  if (!res.ok) throw await httpError(res);
  return res;
}
async function httpError(res: Response): Promise<HttpStatusError> {
  let body: unknown = null;
  const raw = await res.text().catch(() => "");
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw.slice(0, 500);
  }
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof err?.code === "string" ? err.code : `http_${res.status}`;
  return new HttpStatusError(res.status, code, typeof err?.message === "string" ? err.message : `The server answered with status ${res.status}`, body);
}
export async function getJson<T>(url: string, o?: HttpOptions): Promise<T> {
  return (await (await request(url, { method: "GET", headers: { accept: "application/json" } }, o)).json()) as T;
}
export async function postJson<T>(url: string, body: unknown, o?: HttpOptions): Promise<T> {
  const res = await request(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }, o);
  const raw = await res.text();
  return (raw ? JSON.parse(raw) : null) as T;
}

export type SseEvent = { event: string; data: string };
/** Server-sent events parser. Handles CRLF and chunks split anywhere. */
export async function* readSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (done && buffer !== "") buffer += "\n\n";
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line === "") {
          if (data.length > 0) yield { event: event || "message", data: data.join("\n") };
          event = "";
          data = [];
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const v = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = v;
          else if (field === "data") data.push(v);
        }
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
