/** An error that is safe to show to the caller. `extra` is merged into the JSON body next to `error`. */
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "HttpError";
  }
}

const anthropicTypes: Record<number, string> = {
  400: "invalid_request_error", 401: "authentication_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error",
  413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error", 504: "timeout_error", 529: "overloaded_error",
};
/** `{error: {code, message}}` as in SPEC section 13, extended with the fields OpenAI and Anthropic clients read. */
export function errorBody(style: "openai" | "anthropic", status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return style === "anthropic"
    ? { type: "error", error: { type: anthropicTypes[status] ?? "api_error", code, message }, ...extra }
    : { error: { message, type: status < 500 ? "invalid_request_error" : "server_error", param: null, code }, ...extra };
}
