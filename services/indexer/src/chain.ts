import { getChain } from "@infer/config";
import { createPublicClient, fallback, http, type Address, type Abi, type PublicClient } from "viem";

export type ChainClient = PublicClient;
export function createChainClient(env: { CHAIN_ID: number; RPC_URL: string; RPC_FALLBACK_URL?: string | undefined }): ChainClient {
  const opts = { timeout: 20_000, retryCount: 2 } as const;
  const urls = [env.RPC_URL, ...(env.RPC_FALLBACK_URL ? [env.RPC_FALLBACK_URL] : [])];
  return createPublicClient({ chain: getChain(env.CHAIN_ID), transport: fallback(urls.map((u) => http(u, opts))), cacheTime: 0 }) as PublicClient;
}

/** Refuses to run against the wrong network: a mixed-up RPC_URL would fill the index with nonsense. */
export async function assertChainId(client: ChainClient, expected: number): Promise<void> {
  const got = await client.getChainId();
  if (got !== expected) throw new Error(`RPC reports chain ${got}, expected ${expected}`);
}

export type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };
/** Multicall3 where the chain has it, plain parallel calls elsewhere. Any failing call rejects the whole read. */
export async function readMany(client: ChainClient, calls: readonly Call[]): Promise<unknown[]> {
  if (calls.length === 0) return [];
  if (client.chain?.contracts?.multicall3)
    return (await client.multicall({ contracts: calls as never, allowFailure: false })) as unknown[];
  return Promise.all(calls.map((c) => client.readContract(c)));
}
