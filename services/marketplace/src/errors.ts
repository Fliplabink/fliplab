export class MarketError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export const bad = (message: string) => new MarketError(400, "invalid_message", message);
export const forbidden = (message: string) => new MarketError(403, "forbidden", message);
export const missing = (what: string) => new MarketError(404, "not_found", `${what} not found`);
export const conflict = (message: string) => new MarketError(409, "conflict", message);
