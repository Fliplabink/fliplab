import type { Hex } from "./api-types.js";
import { keccak, utf8 } from "./bytes.js";

/** Values canonical JSON can carry. Numbers must be safe integers; decimals travel as strings. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };

function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** SPEC section 6. Throws on floats, unsafe integers and values JSON cannot carry. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isSafeInteger(value)) throw new Error(`Canonical JSON allows safe integers only, got ${value}`);
      return String(value === 0 ? 0 : value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
      const o = value as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort(compareCodePoints);
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`Canonical JSON cannot carry a ${typeof value}`);
  }
}
export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalJson(value));
export const canonicalHash = (value: unknown): Hex => keccak(canonicalBytes(value));

/** Shortest round-trip decimal text without an exponent, e.g. 1e-7 -> "0.0000001". */
export function decimalString(n: number): string {
  if (!Number.isFinite(n)) throw new Error("Number must be finite");
  if (n === 0) return "0";
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n));
  if (!m) throw new Error(`Cannot format ${n}`);
  const [, sign, int, frac = "", exp = "0"] = m;
  let digits = int! + frac;
  let point = int!.length + Number(exp);
  if (point <= 0) {
    digits = "0".repeat(1 - point) + digits;
    point = 1;
  }
  if (point > digits.length) digits += "0".repeat(point - digits.length);
  const whole = digits.slice(0, point).replace(/^0+(?=\d)/, "");
  const rest = digits.slice(point).replace(/0+$/, "");
  return `${sign}${whole}${rest ? `.${rest}` : ""}`;
}

/**
 * Makes an OpenAI-style request signable: every number that is not a safe integer becomes a decimal string and
 * undefined keys are dropped. Senders must transmit exactly this object; `bodyHash` signs its canonical JSON.
 */
export function toWire(value: unknown): Json {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? (value === 0 ? 0 : value) : decimalString(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((v) => toWire(v === undefined ? null : v));
  if (typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = toWire(v);
    return out;
  }
  throw new Error(`Cannot send a ${typeof value}`);
}
