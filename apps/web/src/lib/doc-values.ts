import { ownParams, params } from "@infer/config";
import { formatUnits } from "viem/utils";
import { brand } from "../config/brand.ts";
import { onOwnChain } from "../config/phase.ts";

const pick = (key: string, from: object): unknown => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], from);
const deployment = JSON.parse(process.env.NEXT_PUBLIC_DEPLOYMENT || "{}");
/** Amounts that were set for this deployment and differ from params.ts. */
const sized: Record<string, string> = deployment.sized ?? {};
/** 7200 -> "2 hours". */
export function duration(s: number): string {
  if (s === 0) return "no time";
  for (const [size, name] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const)
    if (s % size === 0 && (s !== 86400 || size === 3600)) return `${s / size} ${name}${s === size ? "" : "s"}`;
  return `${s} seconds`;
}
/**
 * Fills {{name}}, {{chain}} (where the marketplace runs), {{own}} (our own chain), {{ticker}}, {{early}} (the test token of early miners), {{cli}} and
 * {{tokens|pct|time|num:path.in.params}} in a docs page. An unknown name fails the build. Text between {{#own}} and {{/own}}
 * is for our own chain only, text between {{#rh}} and {{/rh}} for the time before it. {{#accounts}} is for deployments where a
 * miner's stake can belong to another wallet than its key, {{#keyonly}} for the others.
 */
export function fillDoc(source: string, own = onOwnChain, accounts = Boolean(deployment.contracts?.MinerAccounts)): string {
  const keep = (_: string, phase: string, text: string) => ((phase === "own") === own ? text : "");
  const keepWay = (_: string, way: string, text: string) => ((way === "accounts") === accounts ? text : "");
  return source.replace(/^\{\{#(accounts|keyonly)\}\}\n([\s\S]*?)^\{\{\/\1\}\}\n/gm, keepWay).replace(/\{\{#(accounts|keyonly)\}\}(.*?)\{\{\/\1\}\}/g, keepWay).replace(/^\{\{#(own|rh)\}\}\n([\s\S]*?)^\{\{\/\1\}\}\n/gm, keep).replace(/\{\{#(own|rh)\}\}(.*?)\{\{\/\1\}\}/g, keep).replace(/\n{3,}/g, "\n\n").replace(/\{\{([\w.:]+)\}\}/g, (_, key: string) => {
    if (key === "name") return brand.name;
    if (key === "chain") return own ? `${brand.name} Chain` : "Robinhood Chain";
    if (key === "own") return `${brand.name} Chain`;
    if (key === "ticker") return brand.token.ticker;
    if (key === "early") return brand.token.early;
    if (key === "cli") return brand.cli.command;
    const [kind, ref = ""] = key.split(":");
    const v = !own && sized[ref] !== undefined ? BigInt(sized[ref]) : pick(ref, own ? ownParams : params);
    if (kind === "tokens" && typeof v === "bigint") return `${Number(formatUnits(v, params.token.decimals)).toLocaleString("en")} ${brand.token.ticker}`;
    if (kind === "pct" && typeof v === "number") return `${v / 100}%`;
    if (kind === "time" && typeof v === "number") return duration(v);
    if (kind === "num" && typeof v === "number") return v.toLocaleString("en");
    throw new Error(`Unknown docs value {{${key}}}`);
  });
}
