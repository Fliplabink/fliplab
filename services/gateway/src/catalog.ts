import { models as knownModels, type ModelConfig } from "@infer/config";
import { sameHex, turnCost, type Hex, type MinerSummary, type Page } from "@infer/protocol";
import { z } from "zod";
import type { ChainSource, OnChainMiner } from "./chain.js";
import { pinnedRequest, readBody, type EndpointPolicy, type Resolver } from "./ssrf.js";

const infoSchema = z.object({
  miner: z.string(),
  demo: z.boolean(),
  demoLabel: z.string().max(200).optional(),
  models: z.array(z.object({ modelHash: z.string(), contextLength: z.number().int().nonnegative().nullish(), toolCalls: z.boolean().nullish() })).max(200),
});
type Probe = { info: z.infer<typeof infoSchema> | null; latencyMs: number | null };
type Record_ = { passed: number; failed: number; suspended: boolean };
export type Heartbeat = { load: bigint; sentAt: number };

export type CatalogMiner = OnChainMiner & {
  demo: boolean; demoLabel: string | null; reachable: boolean; latencyMs: number | null;
  reportedLoad: bigint | null; reportedLastSeen: number | null; audits: { passed: number; failed: number } | null; suspended: boolean;
  details: Map<Hex, { contextLength: number | null; toolCalls: boolean | null }>;
};
export type CatalogModel = {
  id: string; modelHash: Hex; reportedId: string; known: boolean; demo: boolean; miners: number; minPriceInPerM: bigint; minPriceOutPerM: bigint;
  contextLength: number | null; toolCalls: boolean | null; tiers: ("SOFT" | "HARD")[]; firstListedAt: number;
};
export type MatchQuery = {
  modelHash: Hex; inputTokens: number; outputTokens: number; maxPriceInPerM?: bigint; maxPriceOutPerM?: bigint; maxLatencyMs?: number;
  tier?: "SOFT" | "HARD"; allowDemo: boolean; exclude: Hex[]; limit: number;
};
export type Candidate = { miner: CatalogMiner; estimatedCost: bigint; priceInPerM: bigint; priceOutPerM: bigint; score: number };

type Options = {
  chain: ChainSource; policy: EndpointPolicy; refreshSeconds: number; apiUrl?: string; known?: readonly ModelConfig[]; resolver?: Resolver;
  onError?: (what: string, e: unknown) => void;
};

/** One slow miner may not hold up the catalogue: DNS, connection, headers and body of a probe share this limit. */
const PROBE_MS = 5000;
const RECORDS_MS = 10_000;
const within = <T>(ms: number, work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Took too long")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

/** Chain state merged with what each miner reports on /info. The chain wins on prices, models and status. */
export class Catalog {
  private snapshot: CatalogMiner[] = [];
  private at = 0;
  private loading: Promise<void> | null = null;
  private latency = new Map<Hex, number>();
  private heartbeats = new Map<Hex, Heartbeat>();
  private records = new Map<string, Record_>();
  private recordsAt = 0;
  private readonly known: readonly ModelConfig[];

  constructor(private readonly o: Options) {
    this.known = o.known ?? knownModels;
  }

  async miners(): Promise<CatalogMiner[]> {
    const age = Date.now() - this.at;
    if (age > this.o.refreshSeconds * 1000) {
      this.loading ??= this.load().finally(() => {
        this.loading = null;
      });
      // An old snapshot is served while it refreshes, but never one older than ten periods.
      if (!this.at || age > this.o.refreshSeconds * 10_000) await this.loading;
      else this.loading.catch((e) => this.o.onError?.("catalogue refresh", e));
    }
    return this.snapshot;
  }

  heartbeat(miner: Hex, hb: Heartbeat): boolean {
    const key = miner.toLowerCase() as Hex;
    if ((this.heartbeats.get(key)?.sentAt ?? 0) >= hb.sentAt) return false;
    this.heartbeats.set(key, hb);
    const m = this.snapshot.find((x) => x.address === key);
    if (m) Object.assign(m, { reportedLoad: hb.load, reportedLastSeen: hb.sentAt });
    return true;
  }

  private async load(): Promise<void> {
    const [miners] = await Promise.all([this.o.chain.miners(), this.loadRecords()]);
    this.snapshot = await Promise.all(
      miners.map(async (m) => {
        const p = m.state === "Ejected" ? { info: null, latencyMs: null } : await this.probe(m);
        const hb = this.heartbeats.get(m.address);
        const rec = this.records.get(m.address);
        return {
          ...m, demo: p.info?.demo ?? this.isDemoOnly(m), demoLabel: p.info?.demoLabel ?? null, reachable: p.info !== null, latencyMs: p.latencyMs,
          reportedLoad: hb?.load ?? null, reportedLastSeen: hb?.sentAt ?? null, suspended: rec?.suspended ?? false,
          audits: rec ? { passed: rec.passed, failed: rec.failed } : null,
          details: new Map(p.info?.models.map((x) => [x.modelHash.toLowerCase() as Hex, { contextLength: x.contextLength ?? null, toolCalls: x.toolCalls ?? null }])),
        };
      }),
    );
    this.at = Date.now();
  }
  private isDemoOnly(m: OnChainMiner): boolean {
    return m.models.length > 0 && m.models.every((x) => this.config(x.modelHash)?.demo);
  }
  config(hash: Hex): ModelConfig | undefined {
    return this.known.find((k) => sameHex(k.modelHash, hash));
  }

  /** Measures the time to a complete /info answer. Smoothed so that one slow reply does not reorder miners. */
  private async probe(m: OnChainMiner): Promise<Probe> {
    const t0 = performance.now();
    const signal = AbortSignal.timeout(PROBE_MS);
    try {
      const request = pinnedRequest({ endpoint: m.endpoint, path: "/info", method: "GET", policy: this.o.policy, resolver: this.o.resolver, connectTimeoutMs: 3000, timeoutMs: 4000, signal });
      const { res, body } = await within(PROBE_MS, request.then(async (res) => ({ res, body: await readBody(res, 256 * 1024, PROBE_MS) })));
      const info = infoSchema.parse(JSON.parse(body));
      if (res.statusCode !== 200 || !sameHex(info.miner, m.address)) return { info: null, latencyMs: null };
      const measured = performance.now() - t0;
      const prev = this.latency.get(m.address);
      const smooth = prev === undefined ? measured : prev * 0.7 + measured * 0.3;
      this.latency.set(m.address, smooth);
      return { info, latencyMs: Math.round(smooth) };
    } catch {
      return { info: null, latencyMs: null };
    }
  }

  /** Audit history from the read API, when configured. Matching works without it. */
  private async loadRecords(): Promise<void> {
    if (!this.o.apiUrl || Date.now() - this.recordsAt < 60_000) return;
    this.recordsAt = Date.now();
    const total = AbortSignal.timeout(RECORDS_MS);
    try {
      const next = new Map<string, Record_>();
      let cursor: string | null = null;
      for (let page = 0; page < 50; page++) {
        const u = new URL("/v1/miners", this.o.apiUrl);
        u.searchParams.set("limit", "100");
        if (cursor) u.searchParams.set("cursor", cursor);
        const res = await fetch(u, { signal: AbortSignal.any([total, AbortSignal.timeout(4000)]) });
        if (!res.ok) throw new Error(`status ${res.status}`);
        const body = (await res.json()) as Page<MinerSummary>;
        for (const m of body.items) next.set(m.address.toLowerCase(), { ...m.audits, suspended: m.suspended });
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      this.records = next;
    } catch (e) {
      this.o.onError?.("audit records", e);
    }
  }

  async models(): Promise<CatalogModel[]> {
    const byHash = new Map<Hex, { listing: OnChainMiner["models"][number]; miners: CatalogMiner[]; prices: OnChainMiner["models"] }>();
    for (const m of await this.miners()) {
      if (!m.active || m.suspended) continue;
      for (const l of m.models) {
        const key = l.modelHash.toLowerCase() as Hex;
        const e = byHash.get(key) ?? { listing: l, miners: [], prices: [] };
        e.miners.push(m);
        e.prices.push(l);
        byHash.set(key, e);
      }
    }
    const min = (xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
    const out = [...byHash].map(([modelHash, e]): CatalogModel => {
      const cfg = this.config(modelHash);
      const detail = e.miners.map((m) => m.details.get(modelHash)).find((d) => d);
      const reportedId = e.listing.modelId;
      return {
        // Anyone can list any name on chain, so an unknown hash always shows part of the hash in its id.
        id: cfg?.modelId ?? `${reportedId}@${modelHash.slice(2, 10)}`, reportedId, modelHash, known: !!cfg,
        demo: cfg?.demo ?? e.miners.every((m) => m.demo), miners: e.miners.length,
        minPriceInPerM: min(e.prices.map((p) => p.priceInPerM)), minPriceOutPerM: min(e.prices.map((p) => p.priceOutPerM)),
        contextLength: cfg?.contextLength ?? detail?.contextLength ?? null, toolCalls: cfg?.toolCalls ?? detail?.toolCalls ?? null,
        tiers: [...new Set(e.miners.map((m) => m.tier))].sort(), firstListedAt: Math.min(...e.miners.map((m) => m.registeredAt)),
      };
    });
    return out.sort((a, b) => Number(b.known) - Number(a.known) || a.id.localeCompare(b.id));
  }

  /** Accepts a catalogue id, a model hash, or a reported name when exactly one listed model uses it. */
  async findModel(ref: string): Promise<CatalogModel | null> {
    const all = await this.models();
    const exact = all.find((m) => m.id === ref || sameHex(m.modelHash, ref));
    if (exact) return exact;
    const byName = all.filter((m) => m.reportedId === ref);
    return byName.length === 1 ? byName[0]! : null;
  }

  /**
   * Lower score is better: relative price x sqrt(relative latency) x audit factor x load factor.
   * audit factor = 1 + 4 x failed share of audits; load factor = 1 + running turns / 10,
   * at most 2; a frozen miner counts double.
   */
  async match(q: MatchQuery): Promise<Candidate[]> {
    const list: Omit<Candidate, "score">[] = [];
    for (const m of await this.miners()) {
      const l = m.models.find((x) => sameHex(x.modelHash, q.modelHash));
      if (!l || !m.active || m.suspended || !m.reachable || q.exclude.some((x) => sameHex(x, m.address))) continue;
      if (m.demo && !q.allowDemo) continue;
      if (q.tier && m.tier !== q.tier) continue;
      if (q.maxPriceInPerM !== undefined && l.priceInPerM > q.maxPriceInPerM) continue;
      if (q.maxPriceOutPerM !== undefined && l.priceOutPerM > q.maxPriceOutPerM) continue;
      if (q.maxLatencyMs !== undefined && (m.latencyMs ?? Infinity) > q.maxLatencyMs) continue;
      list.push({ miner: m, priceInPerM: l.priceInPerM, priceOutPerM: l.priceOutPerM, estimatedCost: turnCost(q.inputTokens, q.outputTokens, l.priceInPerM, l.priceOutPerM) });
    }
    if (!list.length) return [];
    const cost = (c: { estimatedCost: bigint }) => Number(c.estimatedCost) + 1;
    const speed = (c: { miner: CatalogMiner }) => Math.max(20, c.miner.latencyMs ?? Infinity);
    const cheapest = Math.min(...list.map(cost));
    const fastest = Math.min(...list.map(speed));
    return list
      .map((c) => {
        const a = c.miner.audits;
        const failed = a && a.passed + a.failed > 0 ? a.failed / (a.passed + a.failed) : 0;
        const running = c.miner.reportedLoad ?? c.miner.load;
        const busy = running > 10n ? 1 : Number(running) / 10;
        const score = (cost(c) / cheapest) * Math.sqrt(speed(c) / fastest) * (1 + 4 * failed) * (1 + busy) * (c.miner.frozen ? 2 : 1);
        return { ...c, score: Math.round(score * 1e4) / 1e4 };
      })
      .sort((a, b) => a.score - b.score || a.miner.address.localeCompare(b.miner.address))
      .slice(0, q.limit);
  }
}
