"use client";
import { useBlock, useReadContract } from "wagmi";
import type { UseQueryResult } from "@tanstack/react-query";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { Hex, Page } from "@infer/protocol";
import { ports, type ContractName } from "@infer/config";
import { useNow } from "@/components/ui";
import { ApiError, apiGet, apiUrl } from "@/lib/api";
import { chain, isLocalChain } from "@/lib/chain";
import { useContracts } from "@/lib/deployment";

/** Where evidence bundles are served. Without it the page still accepts a bundle file from disk. */
export const evidenceUrl = (process.env.NEXT_PUBLIC_EVIDENCE_URL || (isLocalChain ? `http://127.0.0.1:${ports.evidence}` : "")).replace(/\/+$/, "");

/**
 * Unix time as the contracts see it. On public chains that is the browser clock. A local chain can be moved forward
 * by hand, so there the offset of the newest block is added. Null until the first reading.
 */
export function useChainNow(): number | null {
  const wall = useNow(1000);
  const block = useBlock({ chainId: chain.id, query: { enabled: isLocalChain, refetchInterval: 4_000, select: (b) => ({ ahead: Number(b.timestamp) - Math.floor(Date.now() / 1000) }) } });
  if (wall === null) return null;
  const ahead = isLocalChain ? (block.data?.ahead ?? 0) : 0;
  return wall + (ahead > 5 ? ahead : 0);
}

type ReadOptions = { enabled?: boolean; refetchInterval?: number | false };
/** Contract view by name. `args` null skips the call. The caller states the return type of the view. */
export function useRead<T>(contract: ContractName, functionName: string, args: readonly unknown[] | null = [], opts: ReadOptions = {}): UseQueryResult<T, Error> {
  const c = useContracts()?.[contract];
  return useReadContract({
    address: c?.address, abi: c?.abi, functionName, args: args ?? undefined, chainId: chain.id,
    query: { enabled: !!c && args !== null && (opts.enabled ?? true), refetchInterval: opts.refetchInterval ?? 10_000 },
  } as never) as unknown as UseQueryResult<T, Error>;
}

/** Cursor pages of a list endpoint, flattened. */
export function usePages<T>(path: string | null, { refetchInterval = 15_000, limit = 50 }: { refetchInterval?: number; limit?: number } = {}) {
  const q = useInfiniteQuery<Page<T>, ApiError, T[], readonly unknown[], string | null>({
    queryKey: ["api", apiUrl, path, "pages", limit],
    initialPageParam: null,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ limit: String(limit), ...(pageParam ? { cursor: pageParam } : {}) });
      return apiGet<Page<T>>(`${path}${path!.includes("?") ? "&" : "?"}${query}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor,
    select: (d) => d.pages.flatMap((p) => p.items),
    enabled: path !== null,
    refetchInterval,
  });
  return q;
}

export const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isHash = (s: string): s is Hex => /^0x[0-9a-fA-F]{64}$/.test(s);
export const isAddr = (s: string): s is Hex => /^0x[0-9a-fA-F]{40}$/.test(s);
