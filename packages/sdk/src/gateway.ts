import { canonicalHash, type Hex, type Json, type SignedStateJson } from "@infer/protocol";
import type { Eip712Context } from "@infer/protocol";
import { getJson, joinUrl, postJson, type HttpOptions } from "./http.js";
import { nextAuthNonce, signRequestAuth, type TypedSigner } from "./signer.js";

const b64 = (x: unknown) => btoa(JSON.stringify(x));
export type PaymentHeaderInput = {
  signer: TypedSigner;
  /** SpendVault address and chain id: the RequestAuth domain. */
  ctx: Eip712Context;
  channelId: Hex;
  /** The exact OpenAI-shaped body, already in wire form (see toWire). */
  body: { [key: string]: Json };
  state?: SignedStateJson;
  miner?: Hex;
  allowFailover?: boolean;
  nonce?: bigint;
};
/** Headers for a paid call to a gateway's /v1/chat/completions. */
export async function paymentHeaders(a: PaymentHeaderInput): Promise<Record<string, string>> {
  const auth = await signRequestAuth(a.signer, a.ctx, { channelId: a.channelId, bodyHash: canonicalHash(a.body), nonce: a.nonce ?? nextAuthNonce() });
  return {
    "x-infer-channel": a.channelId, "x-infer-auth": b64(auth), ...(a.state ? { "x-infer-state": b64(a.state) } : {}),
    ...(a.miner ? { "x-infer-miner": a.miner } : {}), ...(a.allowFailover ? { "x-infer-allow-failover": "1" } : {}),
  };
}
/**
 * Read and match calls of a gateway. Paid turns go through ChannelSession or SessionFlow with the gateway URL as
 * `endpoint`: the gateway forwards /channels/* and /sessions/* to the miner that owns the work.
 */
export class GatewayClient {
  constructor(readonly baseUrl: string, private readonly http: HttpOptions = {}) {}
  private get<T>(path: string): Promise<T> { return getJson<T>(joinUrl(this.baseUrl, path), this.http); }
  models(): Promise<unknown> { return this.get("/v1/models"); }
  miners(): Promise<unknown> { return this.get("/v1/miners"); }
  openRequests(miner: Hex): Promise<unknown> { return this.get(`/v1/requests/open?miner=${miner}`); }
  match(body: { model: string; maxPriceInPerM?: string; maxPriceOutPerM?: string; maxLatencyMs?: number }): Promise<unknown> { return postJson(joinUrl(this.baseUrl, "/v1/match"), body, this.http); }
  health(): Promise<{ ok: boolean; service: string; version: string }> { return this.get("/health"); }
}
