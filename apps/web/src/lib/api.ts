"use client";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { env } from "./env";

export const apiUrl = env.apiUrl;
export const gatewayUrl = env.gatewayUrl;
export const marketplaceUrl = env.marketplaceUrl;
export const faucetUrl = env.faucetUrl;

export class ApiError extends Error {
  /** `detail` is the whole error object the service sent, e.g. with `retryAt`. */
  constructor(readonly status: number, readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
  }
}

type Init = RequestInit & { base?: string; timeoutMs?: number };
/** JSON request against a service. Defaults to the read API; pass `base` for the gateway or marketplace. */
export async function apiGet<T>(path: string, { base = apiUrl, timeoutMs = 10_000, ...init }: Init = {}): Promise<T> {
  if (!base) throw new ApiError(0, "not_configured", "No service address is set for this build.");
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(base + path, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new ApiError(0, "unreachable", "The service did not answer. It may be offline.");
  }
  if (res.status === 204) return undefined as T;
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } & Record<string, unknown> } | null)?.error;
    throw new ApiError(res.status, err?.code ?? "http_error", err?.message ?? `The service answered with status ${res.status}.`, err ?? {});
  }
  if (body === null) throw new ApiError(res.status, "bad_response", "The service sent a reply that could not be read.");
  return body as T;
}

export type UseApiOptions = { enabled?: boolean; refetchInterval?: number | false; base?: string; staleTime?: number; headers?: Record<string, string> };
/** `path` may be null to skip the request. Query key is ["api", base, path], plus the headers if there are any, so mutations can invalidate ["api"]. */
export function useApi<T>(path: string | null, opts: UseApiOptions = {}): UseQueryResult<T, ApiError> {
  const { base = apiUrl, enabled = true, refetchInterval = 15_000, staleTime, headers } = opts;
  return useQuery<T, ApiError>({
    queryKey: ["api", base, path, ...(headers ? [headers] : [])],
    queryFn: ({ signal }) => apiGet<T>(path as string, { base, signal, ...(headers ? { headers } : {}) }),
    enabled: enabled && path !== null,
    refetchInterval,
    ...(staleTime !== undefined ? { staleTime } : {}),
  });
}
