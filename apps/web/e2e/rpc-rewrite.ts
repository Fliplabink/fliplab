import type { Page } from "@playwright/test";
import { toFunctionSelector } from "viem";
import { demo } from "./env";

type Call = { id: number; method: string; params?: [{ data?: string; input?: string }] };
type Reply = { id: number; result?: unknown };
const selector = toFunctionSelector("function reserveBalance()");

/** Lets every request through to the real node and API and changes one answer: the reserve holds nothing. */
export async function emptyReserve(page: Page) {
  await page.route(`${demo.rpcUrl}/**`, async (route) => {
    const body = route.request().postDataJSON() as Call | Call[];
    const res = await route.fetch();
    const calls = Array.isArray(body) ? body : [body];
    const hit = new Set(calls.filter((c) => c.method === "eth_call" && (c.params?.[0].data ?? c.params?.[0].input ?? "").startsWith(selector)).map((c) => c.id));
    if (!hit.size) return route.fulfill({ response: res });
    const json = (await res.json()) as Reply | Reply[];
    const fix = (r: Reply) => (hit.has(r.id) ? { ...r, result: `0x${"0".repeat(64)}` } : r);
    return route.fulfill({ response: res, json: Array.isArray(json) ? json.map(fix) : fix(json) });
  });
}
