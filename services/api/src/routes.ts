import { contractNames } from "@infer/config";
import type { Hex, ServiceStatus } from "@infer/protocol";
import { z } from "zod";
import { cached, type ChainReads } from "./chain-reads.js";
import * as s from "./schemas.js";
import type { Views } from "./views.js";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);

/** Hex in any letter case is accepted and compared in lower case. */
const hexParam = (len: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${len}}$`), `must be 0x and ${len} hex digits`).transform((v) => v.toLowerCase() as Hex);
const addr = hexParam(40);
const hash = hexParam(64);
const list = {
  limit: z.coerce.number().int().min(1).max(100).default(25).describe("Items per page"),
  cursor: z.string().regex(/^\d{1,16}$/).transform(Number).optional().describe("nextCursor of the previous page"),
};

export type Route<P extends z.ZodRawShape = z.ZodRawShape, Q extends z.ZodRawShape = z.ZodRawShape, R extends z.ZodType = z.ZodType> = {
  path: string; summary: string; params: z.ZodObject<P>; query: z.ZodObject<Q>; response: R; responseName: string;
  handler: (p: z.output<z.ZodObject<P>>, q: z.output<z.ZodObject<Q>>) => Promise<z.output<R>>;
};
function route<P extends z.ZodRawShape, Q extends z.ZodRawShape, R extends z.ZodType>(
  path: string, summary: string, params: P, query: Q, [responseName, response]: [string, R], handler: Route<P, Q, R>["handler"],
): Route {
  return { path, summary, params: z.object(params), query: z.object(query), response, responseName, handler } as unknown as Route;
}

export type StatusOptions = { services: { name: string; url: string }[]; timeoutMs?: number };

export function createRoutes(v: Views, chain: ChainReads, status: StatusOptions): Route[] {
  const probe = async ({ name, url }: { name: string; url: string }) => {
    const start = performance.now();
    try {
      const r = await fetch(new URL("health", url.endsWith("/") ? url : `${url}/`), { signal: AbortSignal.timeout(status.timeoutMs ?? 3000) });
      const body = (await r.json()) as { ok?: unknown };
      return { name, ok: r.ok && body.ok === true, latencyMs: Math.round(performance.now() - start) };
    } catch {
      return { name, ok: false, latencyMs: null };
    }
  };
  const serviceStatus = cached(async (): Promise<ServiceStatus> => {
    const [services, head, rewards, state] = await Promise.all([
      Promise.all(status.services.map(probe)), chain.head().catch(() => null), chain.rewards().catch(() => null), v.state(),
    ]);
    return {
      services, chainHead: head, indexedBlock: state.indexedBlock, lagBlocks: head === null ? null : Math.max(0, head - state.indexedBlock),
      reserveFunded: (rewards?.reserveBalance ?? 0n) > 0n,
    };
  }, 5000);

  const workFilter = { ...list, agent: addr.optional(), miner: addr.optional(), model: hash.optional(), status: s.workStatus.optional() };
  const work = async (id: Hex) => { const w = await v.work(id); if (!w) throw notFound("Session or channel"); return w; };

  return [
    route("/v1/stats", "Network totals from indexed events", {}, {}, ["NetworkStats", s.networkStats], () => v.stats()),
    route("/v1/miners", "Registered miners, newest first", {}, { ...list, state: s.minerState.optional(), model: hash.optional() },
      ["MinerSummaryPage", s.page(s.minerSummary)], (_p, q) => v.miners(q)),
    route("/v1/miners/:address", "One miner", { address: addr }, {}, ["MinerDetail", s.minerDetail], async (p) => {
      const m = await v.miner(p.address);
      if (!m) throw notFound("Miner");
      return m;
    }),
    route("/v1/models", "Models served by active miners", {}, list, ["ModelItemPage", s.page(s.modelItem)], (_p, q) => v.models(q)),
    route("/v1/sessions", "Per-session work, newest first", {}, workFilter, ["WorkSummaryPage", s.page(s.workSummary)], (_p, q) => v.works("session", q)),
    route("/v1/sessions/:id", "One session or channel", { id: hash }, {}, ["WorkDetail", s.workDetail], (p) => work(p.id)),
    route("/v1/channels", "Compute channels, newest first", {}, workFilter, ["WorkSummaryPage", s.page(s.workSummary)], (_p, q) => v.works("channel", q)),
    route("/v1/channels/:id", "One channel or session", { id: hash }, {}, ["WorkDetail", s.workDetail], (p) => work(p.id)),
    route("/v1/disputes", "Disputes, newest first", {},
      { ...list, status: s.disputeSummary.shape.status.optional(), miner: addr.optional(), challenger: addr.optional(), work: hash.optional() },
      ["DisputeSummaryPage", s.page(s.disputeSummary)], (_p, q) => v.disputes(q)),
    route("/v1/disputes/:id", "One dispute", { id: hash }, {}, ["DisputeDetail", s.disputeDetail], async (p) => {
      const d = await v.dispute(p.id);
      if (!d) throw notFound("Dispute");
      return d;
    }),
    route("/v1/audits", "Sampled audit reports, newest first", {}, { ...list, pass: z.enum(["true", "false"]).transform((x) => x === "true").optional(), work: hash.optional() },
      ["AuditItemPage", s.page(s.auditItem)], (_p, q) => v.audits(q)),
    route("/v1/slashes", "Slashes, newest first", {}, { ...list, miner: addr.optional() }, ["SlashItemPage", s.page(s.slashItem)], (_p, q) => v.slashes(q)),
    route("/v1/verifiers", "Registered verifiers", {}, list, ["VerifierItemPage", s.page(s.verifierItem)], (_p, q) => v.verifiers(q)),
    route("/v1/stakes/:address", "Staking position, read live from the chain", { address: addr }, {}, ["StakeView", s.stakeView], (p) => chain.stake(p.address)),
    route("/v1/rewards", "Reward reserve, read live, and the latest 30 epochs", {}, {}, ["RewardsOverview", s.rewardsOverview], () => v.rewards()),
    route("/v1/rewards/claims/:address", "Rewards of one account with Merkle proofs", { address: addr }, list, ["ClaimItemPage", s.page(s.claimItem)],
      (p, q) => v.claims(p.address, q)),
    route("/v1/rewards/:epoch", "One epoch with allocations and excluded work", { epoch: z.string().regex(/^\d{1,9}$/).transform(Number) }, {},
      ["EpochDetail", s.epochDetail], async (p) => {
        const e = await v.epoch(p.epoch);
        if (!e) throw notFound("Epoch");
        return e;
      }),
    route("/v1/units", "Compute unit reservations", {}, { ...list, miner: addr.optional(), model: hash.optional() }, ["UnitItemPage", s.page(s.unitItem)], (_p, q) => v.units(q)),
    route("/v1/units/holdings/:address", "Units and redemptions of one account", { address: addr }, list, ["UnitHoldingPage", s.page(s.unitHolding)],
      (p, q) => v.holdings(p.address, q)),
    route("/v1/deals", "Hash-locked deals, newest first", {},
      { ...list, account: addr.optional(), sender: addr.optional(), recipient: addr.optional(), state: s.dealState.optional(), hashlock: hash.optional() },
      ["DealItemPage", s.page(s.dealItem)], (_p, q) => v.deals(q)),
    route("/v1/events", "Raw protocol events, newest first. Token transfers are not included", {},
      { ...list, contract: z.enum(contractNames).optional(), name: z.string().regex(/^\w{1,64}$/).optional(), work: hash.optional(), tx: hash.optional() },
      ["ProtocolEventPage", s.page(s.protocolEvent)], (_p, q) => v.events(q)),
    route("/v1/accounts/:address", "Recent work and open channels of one account", { address: addr }, {}, ["AccountView", s.accountView], (p) => v.account(p.address)),
    route("/v1/status", "Service health and indexer lag", {}, {}, ["ServiceStatus", s.serviceStatus], () => serviceStatus()),
  ];
}
