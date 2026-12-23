import type { IncomingMessage } from "node:http";
import { canonicalHash, isHash, parseUint, sameHex, type AuthJson, type Hex, type Json } from "@infer/protocol";
import { z } from "zod";
import type { CatalogMiner } from "./catalog.js";
import type { ChainSource, Work } from "./chain.js";
import { HttpError } from "./errors.js";
import { EndpointError, pinnedRequest, type EndpointPolicy, type Resolver } from "./ssrf.js";

export const hashSchema = z.string().refine((s): s is Hex => isHash(s), "must be a 32-byte hex value");
export const uintSchema = z.union([z.string(), z.number()]).refine((v) => {
  try {
    parseUint(v);
    return true;
  } catch {
    return false;
  }
}, "must be an unsigned integer");
export const authSchema = z.object({
  nonce: uintSchema,
  expiresAt: z.number().int().positive(),
  signature: z.string().regex(/^0x([0-9a-fA-F]{2}){1,2048}$/),
});
export const stateSchema = z.object({
  state: z.object({ channelId: hashSchema, nonce: uintSchema, cumulativeAmount: uintSchema, transcriptRoot: hashSchema, turnCount: z.number().int().nonnegative() }),
  signature: z.string().regex(/^0x([0-9a-fA-F]{2}){1,2048}$/),
});
export type SignedCall = { id: Hex; auth: z.infer<typeof authSchema>; state?: z.infer<typeof stateSchema> };
const alternatesSchema = z.array(z.object({ channel: hashSchema, auth: authSchema, state: stateSchema.optional() })).max(3);

function decodeHeader<T>(name: string, value: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(value, "base64").toString("utf8")));
  } catch {
    throw new HttpError(400, "invalid_header", `${name} must be base64 of a valid JSON value`);
  }
}
type Headers = Record<string, string | string[] | undefined>;
const one = (h: Headers, k: string): string | undefined => (typeof h[k] === "string" ? h[k] : undefined);

export type PaymentHeaders = { calls: SignedCall[]; miner?: string; allowFailover: boolean };
export function readPaymentHeaders(h: Headers, keyChannel: Hex | null): PaymentHeaders {
  const id = one(h, "x-infer-channel") ?? keyChannel;
  const auth = one(h, "x-infer-auth");
  if (!id || !auth)
    throw new HttpError(402, "payment_required",
      "This network is paid per turn from a payment channel. Send x-infer-channel and x-infer-auth (a signed RequestAuth). The CLI and SDKs do this for you.");
  if (!isHash(id)) throw new HttpError(400, "invalid_header", "x-infer-channel must be a 32-byte hex value");
  const state = one(h, "x-infer-state");
  const calls: SignedCall[] = [{ id, auth: decodeHeader("x-infer-auth", auth, authSchema), ...(state ? { state: decodeHeader("x-infer-state", state, stateSchema) } : {}) }];
  const allowFailover = one(h, "x-infer-allow-failover") === "1";
  const more = one(h, "x-infer-failover");
  if (more && allowFailover) for (const a of decodeHeader("x-infer-failover", more, alternatesSchema)) calls.push({ id: a.channel, auth: a.auth, state: a.state });
  return { calls, miner: one(h, "x-infer-miner"), allowFailover };
}

type Deps = {
  chain: ChainSource; policy: EndpointPolicy; resolver?: Resolver; timeoutMs: number;
  endpointOf(miner: Hex): Promise<string>;
  /** Throws a 429 when the channel is over its limit. Called only after the signature is verified. */
  limit(id: Hex): void;
};
export type Served = { res: IncomingMessage; work: Work };

/** Sends signed turns to the miner that owns the channel. Never looks at, stores or logs the messages. */
export class Forwarder {
  /** Channels that have reached a miner through this gateway: failover is off for them from then on. */
  private used = new Set<Hex>();
  constructor(private readonly d: Deps) {}

  async owner(id: Hex, kind?: Work["kind"]): Promise<Work> {
    const w = await this.d.chain.work(id);
    if (!w || (kind && w.kind !== kind)) throw new HttpError(404, "unknown_channel", "No open channel or accepted session with this id");
    return w;
  }

  /** `request` must already be in wire form (integers and decimal strings only). */
  async turn(request: Json, calls: SignedCall[], o: { miner?: string; allowFailover: boolean; kind?: Work["kind"]; signal?: AbortSignal; alternatives?: (w: Work) => Promise<CatalogMiner[]> }): Promise<Served> {
    let bodyHash: Hex;
    try {
      bodyHash = canonicalHash(request);
    } catch (e) {
      throw new HttpError(400, "invalid_request", e instanceof Error ? e.message : "Request cannot be signed");
    }
    const text = JSON.stringify(request);
    const first = calls[0]!;
    let failure: EndpointError | undefined;
    let failed: Work | undefined;
    for (const call of calls) {
      const work = await this.owner(call.id, o.kind);
      if (call === first && o.miner && !sameHex(o.miner, work.miner))
        throw new HttpError(409, "miner_mismatch", "This channel was opened with a different miner. Open a channel with the miner you want", { infer: { miner: work.miner } });
      if (!work.open) throw new HttpError(409, "channel_closed", "This channel or session does not accept new turns");
      await this.checkAuth(work, call, bodyHash);
      this.d.limit(call.id);
      const body = `{"request":${text},"auth":${JSON.stringify(wireAuth(call.auth))}${call.state && work.kind === "channel" ? `,"state":${JSON.stringify(call.state)}` : ""}}`;
      try {
        const res = await this.send(work, "turns", body, o.signal);
        this.markUsed(call.id);
        return { res, work };
      } catch (e) {
        if (!(e instanceof EndpointError)) throw e;
        failure = e;
        failed ??= work;
        const fresh = !e.sent && !this.used.has(call.id) && (call.state?.state.turnCount ?? 0) === 0 && work.nonce === 0n;
        if (e.sent) this.markUsed(call.id);
        if (!o.allowFailover || !fresh) break;
      }
    }
    const list = o.allowFailover && failed && o.alternatives ? await o.alternatives(failed) : [];
    throw new HttpError(failure!.code === "miner_timeout" ? 504 : 502, failure!.code, failure!.message, {
      infer: { miner: failed?.miner, alternatives: list.map((m) => ({ miner: m.address, demo: m.demo, latencyMs: m.latencyMs })) },
    });
  }

  async send(work: Work, action: string, body: string, signal?: AbortSignal): Promise<IncomingMessage> {
    return pinnedRequest({
      endpoint: await this.d.endpointOf(work.miner), path: `/${work.kind === "channel" ? "channels" : "sessions"}/${work.id}/${action}`,
      method: "POST", body, policy: this.d.policy, resolver: this.d.resolver, timeoutMs: this.d.timeoutMs, signal, accept: "application/json, text/event-stream",
    });
  }

  async checkAuth(work: { id: Hex; signer: Hex }, call: Pick<SignedCall, "auth">, bodyHash: Hex): Promise<void> {
    const { auth } = call;
    if (auth.expiresAt <= Date.now() / 1000) throw new HttpError(401, "auth_expired", "The signed request has expired");
    const ok = await this.d.chain.verifyAuth(work.signer, { channelId: work.id, bodyHash, nonce: parseUint(auth.nonce), expiresAt: BigInt(auth.expiresAt) }, auth.signature as Hex);
    if (!ok) throw new HttpError(401, "invalid_signature", "The signature does not match the channel signer and this exact request");
  }

  private markUsed(id: Hex): void {
    this.used.add(id);
    if (this.used.size > 50_000) this.used.delete(this.used.values().next().value as Hex);
  }
}
const wireAuth = (a: SignedCall["auth"]): AuthJson => ({ nonce: String(a.nonce), expiresAt: a.expiresAt, signature: a.signature as Hex });
