import { type Account, type Hex, type LocalAccount, type WalletClient } from "viem";
import { requestAuthTypedData, type AuthJson, type Eip712Context } from "@infer/protocol";

type TypedData = { domain: object; types: object; primaryType: string; message: object };
/** Signs EIP-712 data for channel states, results and request headers. */
export type TypedSigner = { address: Hex; signTypedData(data: TypedData): Promise<Hex> };

export function signerFromAccount(account: LocalAccount): TypedSigner {
  return { address: account.address, signTypedData: (d) => account.signTypedData(d as never) };
}
export function signerFromWallet(wallet: WalletClient, account: Account | Hex | undefined = wallet.account): TypedSigner {
  if (!account) throw new Error("The wallet has no account");
  return { address: typeof account === "string" ? account : account.address, signTypedData: (d) => wallet.signTypedData({ ...(d as object), account } as never) };
}

let last = 0n;
/** Strictly increasing within a process and across restarts (microseconds since 1970). */
export function nextAuthNonce(previous = 0n): bigint {
  const now = BigInt(Date.now()) * 1000n;
  last = [now, last + 1n, previous + 1n].reduce((a, b) => (a > b ? a : b));
  return last;
}
/** `ctx.contract` is the SpendVault address. */
export async function signRequestAuth(signer: TypedSigner, ctx: Eip712Context, a: { channelId: Hex; bodyHash: Hex; nonce: bigint; ttlSeconds?: number }): Promise<AuthJson> {
  const expiresAt = Math.floor(Date.now() / 1000) + (a.ttlSeconds ?? 300);
  const signature = await signer.signTypedData(requestAuthTypedData(ctx, { channelId: a.channelId, bodyHash: a.bodyHash, nonce: a.nonce, expiresAt: BigInt(expiresAt) }));
  return { nonce: a.nonce.toString(), expiresAt, signature };
}
