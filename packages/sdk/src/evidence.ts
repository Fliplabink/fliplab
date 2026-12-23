import { isHash, sameHex, sha256Hex, uploadTypedData, type Eip712Context, type Hex } from "@infer/protocol";
import { InferError } from "./errors.js";
import { joinUrl, request, type HttpOptions } from "./http.js";
import type { TypedSigner } from "./signer.js";

const MAX_BYTES = 64 * 1024 * 1024;
/** Downloads evidence and refuses content whose sha256 differs from the id. */
export async function fetchEvidence(baseUrl: string, hash: Hex, o: HttpOptions & { maxBytes?: number } = {}): Promise<Uint8Array> {
  if (!isHash(hash)) throw new InferError("bad_hash", "Evidence id must be 32 bytes of hex");
  const res = await request(joinUrl(baseUrl, `/evidence/${hash.slice(2)}`), { method: "GET" }, { timeoutMs: 60_000, ...o });
  const max = o.maxBytes ?? MAX_BYTES;
  if (Number(res.headers.get("content-length") ?? 0) > max) throw new InferError("too_large", "The evidence file is larger than allowed");
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        throw new InferError("too_large", "The evidence file is larger than allowed");
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  if (!sameHex(sha256Hex(bytes), hash)) throw new InferError("hash_mismatch", "The downloaded evidence does not match its hash");
  return bytes;
}
/** Uploads evidence as the miner that signed the work. `ctx.contract` is the EvidenceStore address. */
export async function uploadEvidence(baseUrl: string, bytes: Uint8Array, a: { workId: Hex; signer: TypedSigner; ctx: Eip712Context; ttlSeconds?: number }, o: HttpOptions = {}): Promise<Hex> {
  const contentHash = sha256Hex(bytes);
  const expiresAt = Math.floor(Date.now() / 1000) + (a.ttlSeconds ?? 600);
  const signature = await a.signer.signTypedData(uploadTypedData(a.ctx, { contentHash, workId: a.workId, expiresAt: BigInt(expiresAt) }));
  await request(joinUrl(baseUrl, `/evidence/${contentHash.slice(2)}`), {
    method: "PUT", body: bytes as Uint8Array<ArrayBuffer>,
    headers: { "content-type": "application/octet-stream", "x-infer-work": a.workId, "x-infer-expires": String(expiresAt), "x-infer-signature": signature },
  }, { timeoutMs: 120_000, ...o });
  return contentHash;
}
