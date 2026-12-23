"use client";
import { base64Encode, canonicalHash, marketMessageTypedData, ZERO_HASH, type Bid, type Hex, type Job, type Json, type SignedMessage } from "@infer/protocol";
import { signerFromWallet } from "@infer/sdk";
import { recoverTypedDataAddress, type PublicClient, type WalletClient } from "viem";
import { apiGet, marketplaceUrl } from "@/lib/api";
import { chain } from "@/lib/chain";
import { getContracts } from "@/lib/deployment";
import { same } from "@/features/shared/chain";

/** Messages that belong to no room are signed for the zero room. */
export const NO_ROOM = ZERO_HASH;
export type JobDetail = Job & { bids: Bid[] };

/** Bodies as the marketplace reads them. The signature covers the canonical JSON of the body, so these are the exact fields sent. */
export type Bodies = {
  chat: { text: string };
  room: { name: string; topic: string; private: boolean };
  profile: { name: string; bio: string };
  job: { title: string; description: string; budget: string; token: Hex };
  bid: { jobId: string; amount: string; note: string };
  bid_accept: { jobId: string; bidId: string };
  job_done: { jobId: string; payment: NonNullable<Job["payment"]> } | { jobId: string; cancelled: true };
  deal_offer: { token: Hex; amount: string; hashlock: Hex; timeoutHours: number; note: string };
  deal_accept: { offerId: string; dealId: Hex };
  report: { messageId: string; reason: string };
  invite: { address: Hex };
};
const ctx = () => {
  const c = getContracts()?.HashlockEscrow;
  if (!c) throw new Error("Contracts are not deployed on this network yet.");
  return { chainId: chain.id, contract: c.address };
};
const typed = (m: Pick<SignedMessage, "roomId" | "author" | "kind" | "body" | "nonce" | "sentAt">) =>
  marketMessageTypedData(ctx(), { roomId: m.roomId, author: m.author, kind: m.kind, bodyHash: canonicalHash(m.body as Json), nonce: BigInt(m.nonce), sentAt: BigInt(m.sentAt) });

let last = 0n;
/** Nonces only have to grow for each author. Microseconds do, across tabs and reloads. */
const nextNonce = () => { const t = BigInt(Date.now()) * 1000n; last = t > last ? t : last + 1n; return last; };

export async function signMessage<K extends keyof Bodies>(wallet: WalletClient, kind: K, body: Bodies[K], roomId: Hex = NO_ROOM): Promise<Omit<SignedMessage, "id">> {
  const signer = signerFromWallet(wallet);
  const m = { roomId, author: signer.address, kind, body: body as unknown as Record<string, unknown>, nonce: nextNonce().toString(), sentAt: Math.floor(Date.now() / 1000) };
  return { ...m, signature: await signer.signTypedData(typed(m)) };
}
export async function postMessage<T = SignedMessage>(m: Omit<SignedMessage, "id">): Promise<T> {
  return apiGet<T>(m.kind === "room" ? "/v1/rooms" : "/v1/messages", { base: marketplaceUrl, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m) });
}
/** A signed "join" that is never posted. It lets a member read a private room for a day. */
export const readPass = async (wallet: WalletClient, roomId: Hex): Promise<SignedMessage> => ({ id: "", ...(await signMessage(wallet, "chat", { text: "join" }, roomId)) });
/** How the marketplace takes a read pass on a plain request. Without it the history of a private room is refused. */
export const passHeaders = (pass: SignedMessage) => ({ "x-infer-auth": base64Encode(new TextEncoder().encode(JSON.stringify(pass))) });
/** Checks the author's signature here, so a bad server cannot put words in someone's mouth. */
export async function checkMessage(m: SignedMessage, client: PublicClient | undefined): Promise<boolean> {
  try {
    const t = typed(m);
    if (same(await recoverTypedDataAddress({ ...t, signature: m.signature } as never).catch(() => null), m.author)) return true;
    return client ? await client.verifyTypedData({ ...t, address: m.author, signature: m.signature } as never) : false;
  } catch {
    return false;
  }
}
