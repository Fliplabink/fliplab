import { formatUnits, isAddress, parseUnits } from "viem";
import { isHash, type Hex } from "@infer/protocol";

/** A problem the person can fix. Printed without a stack trace. */
export class CliError extends Error {}

export function parseAmount(text: string, name = "amount"): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(text)) throw new CliError(`${name} must be a number of tokens such as 12.5`);
  const v = parseUnits(text, 18);
  if (v <= 0n) throw new CliError(`${name} must be larger than zero`);
  return v;
}
/** At most 6 decimals, never rounded up. */
export function showAmount(v: bigint): string {
  const s = formatUnits(v, 18);
  const short = s.includes(".") ? s.replace(/(\.\d{0,6})\d*$/, "$1").replace(/\.?0*$/, "") : s;
  return short === "0" && v > 0n ? "<0.000001" : short;
}
export function parseAddress(text: string, name = "address"): Hex {
  if (!isAddress(text, { strict: false })) throw new CliError(`${name} is not a valid address`);
  return text;
}
export function parseHash(text: string, name = "id"): Hex {
  if (!isHash(text)) throw new CliError(`${name} must be 0x followed by 64 hex digits`);
  return text;
}
/** "90m", "24h", "7d" to seconds. */
export function parseDuration(text: string): number {
  const m = /^(\d{1,6})([mhd])$/.exec(text);
  const s = m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"] : 0;
  if (s <= 0) throw new CliError("Give a duration such as 90m, 24h or 7d");
  return s;
}
export const showTime = (unix: number | bigint): string => new Date(Number(unix) * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
/** Text from miners and services is printed on a terminal, so control characters are removed. */
export const clean = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 300);
export function table(head: string[], rows: string[][]): string {
  const all = [head, ...rows].map((r) => r.map(clean));
  const width = head.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((c, i) => c.padEnd(width[i]!)).join("  ").trimEnd()).join("\n");
}

export type Limits = { topUp: bigint; maxChannel: bigint; budget: bigint };
export function nestedLimits(o: { topUp: string; maxChannel: string; budget: string }): Limits {
  const l = { topUp: parseAmount(o.topUp, "--top-up"), maxChannel: parseAmount(o.maxChannel, "--max-channel"), budget: parseAmount(o.budget, "--budget") };
  if (l.topUp > l.maxChannel) throw new CliError("--top-up must not be larger than --max-channel");
  if (l.maxChannel > l.budget) throw new CliError("--max-channel must not be larger than --budget");
  return l;
}
/** Plain http is only fine on this machine: requests carry prompts. */
export function checkEndpoint(text: string, name = "--endpoint"): string {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new CliError(`${name} is not a valid URL`);
  }
  if (u.username || u.password) throw new CliError(`${name} must not contain a user name or password`);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new CliError(`${name} must use https`);
  return u.href.replace(/\/+$/, "");
}
