"use client";
import { useMemo } from "react";
import { models as known } from "@infer/config";
import { canonicalBytes, estimateFlops, turnCost, turnRequest, type Hex, type MinerSummary, type ModelItem, type Page } from "@infer/protocol";
import { wireChat, type ChatRequest } from "@infer/sdk";
import { useApi } from "@/lib/api";
import { same } from "@/features/shared/chain";

/** `fresh`: the miner reported in during the last 15 minutes, so it is likely to answer. */
export type Offer = { miner: MinerSummary; priceIn: bigint; priceOut: bigint; fresh: boolean };
const FRESH_SECONDS = 900;
export type CatalogModel = { modelHash: Hex; modelId: string; contextLength: number | null; toolCalls: boolean | null; offers: Offer[]; demoOnly: boolean };

/** Models that at least one miner can take work for right now, with the miners' own prices. Miners that were heard from lately come first, then the cheapest. */
export function useCatalog() {
  const miners = useApi<Page<MinerSummary>>("/v1/miners?state=Active&limit=100");
  const models = useApi<Page<ModelItem>>("/v1/models?limit=100");
  const list = useMemo(() => {
    if (!miners.data) return undefined;
    const now = Date.now() / 1000;
    const by = new Map<string, CatalogModel>();
    for (const m of miners.data.items) {
      if (m.state !== "Active" || m.suspended) continue;
      for (const x of m.models) {
        const key = x.modelHash.toLowerCase();
        const info = models.data?.items.find((i) => same(i.modelHash, x.modelHash));
        const entry = by.get(key) ?? { modelHash: x.modelHash, modelId: x.modelId, contextLength: info?.contextLength ?? null, toolCalls: info?.toolCalls ?? null, offers: [], demoOnly: true };
        entry.offers.push({ miner: m, priceIn: BigInt(x.priceInPerM), priceOut: BigInt(x.priceOutPerM), fresh: now - (m.reportedLastSeen ?? 0) < FRESH_SECONDS });
        entry.demoOnly &&= m.demo;
        by.set(key, entry);
      }
    }
    for (const e of by.values()) e.offers.sort((a, b) => Number(b.fresh) - Number(a.fresh) || (a.priceOut + a.priceIn < b.priceOut + b.priceIn ? -1 : 1));
    return [...by.values()].sort((a, b) => Number(b.offers[0]!.fresh) - Number(a.offers[0]!.fresh) || a.modelId.localeCompare(b.modelId));
  }, [miners.data, models.data]);
  return { list, error: miners.error, refetch: miners.refetch };
}

/** Same rough input estimate the SDK uses: about three bytes to a token. */
export const roughInput = (modelId: string, r: ChatRequest) => {
  const c = turnRequest(wireChat(modelId, r));
  return Math.ceil(canonicalBytes(c).length / 3) + 8 * c.messages.length + 32;
};
/** Fee and stated compute for a one-off session. Miners price the stated compute at their dearer rate, so the fee has to cover that. */
export function sessionQuote(model: CatalogModel, offer: Offer, r: ChatRequest): { fee: bigint; flops: bigint; tokens: number } {
  const wanted = roughInput(model.modelId, r) + (r.max_tokens ?? 0);
  const tokens = model.contextLength ? Math.min(wanted, model.contextLength) : wanted;
  const parameters = known.find((k) => same(k.modelHash, model.modelHash))?.parameters;
  const top = offer.priceIn > offer.priceOut ? offer.priceIn : offer.priceOut;
  const fee = turnCost(0, tokens, 0n, top);
  return { fee: fee > 0n ? fee : 1n, flops: parameters ? estimateFlops(parameters, tokens, 0) : 0n, tokens };
}
