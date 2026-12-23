import { formatUnits, parseUnits } from "viem/utils";

const group = (int: string) => int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export type FormatAmountOptions = { decimals?: number; maxFraction?: number; symbol?: string };
/** Base units to a readable number, truncated (never rounded up). Tiny non-zero values show as "<0.0001". */
export function formatAmount(value: bigint | string | null | undefined, opts: FormatAmountOptions = {}): string {
  const { decimals = 18, maxFraction = 4, symbol } = opts;
  if (value === null || value === undefined || value === "") return "—";
  const raw = BigInt(value);
  const neg = raw < 0n;
  const [int = "0", frac = ""] = formatUnits(neg ? -raw : raw, decimals).split(".");
  const cut = frac.slice(0, maxFraction).replace(/0+$/, "");
  let out = group(int) + (cut ? `.${cut}` : "");
  if (raw !== 0n && int === "0" && !cut) out = maxFraction > 0 ? `<0.${"0".repeat(maxFraction - 1)}1` : "<1";
  return `${neg ? "-" : ""}${out}${symbol ? ` ${symbol}` : ""}`;
}

/** Text typed by a person to base units. Returns null for anything that is not a plain positive decimal that fits. */
export function parseAmount(text: string, decimals = 18): bigint | null {
  const t = text.trim().replace(/,(?=\d{3}(\D|$))/g, "");
  const m = /^(\d+)(?:\.(\d*))?$|^\.(\d+)$/.exec(t);
  if (!m) return null;
  if ((m[2] ?? m[3] ?? "").length > decimals) return null;
  return parseUnits(t.startsWith(".") ? `0${t}` : t.replace(/\.$/, ""), decimals);
}

/** Fixed UTC format, so server and browser render the same text. */
export function formatUnix(seconds: number | bigint | null | undefined, opts: { time?: boolean } = {}): string {
  const s = Number(seconds ?? 0);
  if (!s) return "—";
  const iso = new Date(s * 1000).toISOString();
  return opts.time === false ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const flopUnits = ["", "K", "M", "G", "T", "P", "E", "Z", "Y"];
export function formatFlops(value: bigint | string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const digits = BigInt(value).toString();
  const step = Math.min(Math.floor((digits.length - 1) / 3), flopUnits.length - 1);
  if (step === 0) return `${digits} FLOPs`;
  const head = digits.length - step * 3;
  const frac = digits.slice(head, head + 2).replace(/0+$/, "");
  return `${group(digits.slice(0, head))}${frac ? `.${frac}` : ""} ${flopUnits[step]}FLOPs`;
}

export const formatInt = (v: number | string | bigint | null | undefined) => (v === null || v === undefined || v === "" ? "—" : group(BigInt(v).toString()));
export const formatBps = (bps: number) => `${(bps / 100).toString()}%`;

export function shortHash(hash: string | null | undefined, lead = 6, tail = 4): string {
  if (!hash) return "—";
  return hash.length <= lead + tail + 3 ? hash : `${hash.slice(0, lead)}…${hash.slice(-tail)}`;
}

/** 93784 -> "1d 2h", 65 -> "1m 5s". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const parts: [number, string][] = [[Math.floor(s / 86400), "d"], [Math.floor((s % 86400) / 3600), "h"], [Math.floor((s % 3600) / 60), "m"], [s % 60, "s"]];
  const first = parts.findIndex(([n]) => n > 0);
  if (first < 0) return "0s";
  return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => `${n}${u}`).join(" ");
}
