"use client";
import { ChannelSession, InferClient, WebStorageChannelStore, signerFromAccount, signerFromWallet, type TypedSigner } from "@infer/sdk";
import type { Hex } from "@infer/protocol";
import { createPublicClient, createWalletClient, fallback, http, type PublicClient, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrls } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { evidenceUrl } from "@/features/shared/chain";

/** Who signs turns: the connected wallet, or a limited key made in this tab that spends from the owner's vault. */
export type Identity = { kind: "wallet" | "key"; address: Hex; signer: TypedSigner; client: InferClient; owner?: Hex; walletClient: WalletClient };

const transport = () => fallback((rpcUrls.length ? rpcUrls : chain.rpcUrls.default.http).map((u) => http(u)));
const reader = () => createPublicClient({ chain, transport: transport() }) as PublicClient;
function makeClient(walletClient: WalletClient): InferClient {
  const deployment = getDeployment();
  if (!deployment) throw new Error("Contracts are not deployed on this network yet.");
  return new InferClient({ chain, deployment, publicClient: reader(), walletClient, ...(evidenceUrl ? { evidenceUrl } : {}) });
}
export function walletIdentity(walletClient: WalletClient): Identity {
  return { kind: "wallet", address: walletClient.account!.address, signer: signerFromWallet(walletClient), client: makeClient(walletClient), walletClient };
}

const KEY = "infer.session-key";
type Stored = { key: Hex; owner: Hex; chainId: number };
/** The key lives in sessionStorage: it is gone when the tab closes, and it can spend no more than its limits. */
export function loadSessionKey(): Identity | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Stored | null;
    if (!s || s.chainId !== chain.id || !/^0x[0-9a-f]{64}$/.test(s.key)) return null;
    const account = privateKeyToAccount(s.key);
    const walletClient = createWalletClient({ account, chain, transport: transport() });
    return { kind: "key", address: account.address, signer: signerFromAccount(account), client: makeClient(walletClient), owner: s.owner, walletClient };
  } catch {
    return null;
  }
}
export function createSessionKey(owner: Hex): Identity {
  sessionStorage.setItem(KEY, JSON.stringify({ key: generatePrivateKey(), owner, chainId: chain.id } satisfies Stored));
  return loadSessionKey()!;
}
export const forgetSessionKey = () => sessionStorage.removeItem(KEY);

/** Channel records hold hashes and signatures, never prompts, so they may outlive the tab. */
export const channelStore = () => new WebStorageChannelStore(localStorage);
export const openSession = (id: Identity, channelId: Hex) => ChannelSession.resume({ client: id.client, signer: id.signer, store: channelStore() }, channelId);
