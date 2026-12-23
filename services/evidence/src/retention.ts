import { params } from "@infer/config";
import type { Hex } from "@infer/protocol";
import type { EvidenceChain } from "./chain.js";
import type { Store } from "./store.js";

/** Longest time between upload and the on-chain record: a channel may stay open this long, then has its close window. */
const UNRECORDED_TTL = params.channel.maxDuration + params.channel.challengePeriod + params.dispute.challengeWindow + params.evidence.retentionAfterWindow;
export type Sweep = { deleted: string[]; kept: number; failed: number };

/**
 * Deletes an object only when every work that refers to it is past challengeDeadline + retentionAfterWindow and has no
 * open dispute. Any chain or storage error keeps the object: the next run tries again.
 */
export async function sweep(store: Store, chain: EvidenceChain, systemNow = Math.floor(Date.now() / 1000)): Promise<Sweep> {
  const out: Sweep = { deleted: [], kept: 0, failed: 0 };
  // The earlier clock wins, so neither a slow chain nor a fast server clock can delete early.
  const now = Math.min(systemNow, await chain.now());
  for await (const { hash, meta } of store.list()) {
    try {
      const works = new Set<Hex>([...(meta.workIds as Hex[]), ...(await chain.committedWorks(`0x${hash}`))]);
      let keepUntil = meta.storedAt + (works.size ? 0 : UNRECORDED_TTL);
      let disputed = false;
      for (const w of works) {
        const r = await chain.retentionOf(w);
        disputed ||= r.openDispute;
        keepUntil = Math.max(keepUntil, r.recorded ? r.challengeDeadline + params.evidence.retentionAfterWindow : meta.storedAt + UNRECORDED_TTL);
      }
      if (disputed || now <= keepUntil) out.kept++;
      else {
        await store.remove(hash);
        out.deleted.push(hash);
      }
    } catch {
      out.failed++;
    }
  }
  return out;
}
