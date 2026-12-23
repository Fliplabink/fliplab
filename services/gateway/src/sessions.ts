import { encodeFunctionData } from "viem";
import type { Deployment } from "@infer/config";
import { abis, canonicalHash, estimateFlops, isAddressHex, isHash, parseUint, toWire, ZERO_ADDRESS, type Hex, type SessionRequest } from "@infer/protocol";
import { z } from "zod";
import type { Catalog } from "./catalog.js";
import { HttpError } from "./errors.js";
import { hashSchema, uintSchema } from "./forward.js";

export const addressSchema = z.string().refine((s): s is Hex => isAddressHex(s), "must be an address");
export const RELAY = {
  offered: false,
  reason: "SessionEscrow requires the agent to send the transaction, so the gateway cannot relay it safely. Send the calls from your wallet.",
} as const;

export const sessionBody = z
  .object({
    model: z.string().max(200).optional(),
    modelHash: hashSchema.optional(),
    /** The OpenAI-shaped request. Hashed here and dropped; it is never stored. */
    request: z.record(z.string(), z.unknown()).optional(),
    requestCommitment: hashSchema.optional(),
    fee: uintSchema,
    agent: addressSchema,
    preferredMiner: addressSchema.default(ZERO_ADDRESS),
    /** Also the time the miner has to submit, on top of the contract's fixed grace. The contract refuses 0. */
    maxLatencyMs: z.number().int().min(1).max(0xffffffff).default(60_000),
    confidential: z.boolean().default(false),
    flops: uintSchema.optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    acceptDeadline: z.number().int().positive().optional(),
    /** Set when a spend-vault delegate posts for `agent` (the vault owner). */
    viaVault: z.boolean().default(false),
  })
  .strict();

export async function buildSession(b: z.infer<typeof sessionBody>, deployment: Deployment, catalog: Catalog, now = Math.floor(Date.now() / 1000)) {
  const c = deployment.contracts;
  const model = b.modelHash ? await catalog.findModel(b.modelHash) : b.model ? await catalog.findModel(b.model) : null;
  const modelHash = b.modelHash ?? model?.modelHash;
  if (!modelHash) throw new HttpError(b.model ? 404 : 400, "unknown_model", b.model ? "No miner lists this model" : "Send model or modelHash");
  let requestCommitment = b.requestCommitment;
  if (b.request) {
    const computed = canonicalHash(toWire(b.request));
    if (requestCommitment && requestCommitment.toLowerCase() !== computed) throw new HttpError(400, "commitment_mismatch", "requestCommitment does not match request");
    requestCommitment = computed;
  }
  if (!requestCommitment || !isHash(requestCommitment)) throw new HttpError(400, "invalid_request", "Send request or requestCommitment");
  let flops = b.flops === undefined ? undefined : parseUint(b.flops);
  if (flops === undefined) {
    const cfg = catalog.config(modelHash);
    if (!cfg || b.inputTokens === undefined || b.outputTokens === undefined)
      throw new HttpError(400, "invalid_request", "Send flops, or inputTokens and outputTokens for a model whose size is known");
    flops = estimateFlops(cfg.parameters, b.inputTokens, b.outputTokens);
  }
  const acceptDeadline = b.acceptDeadline ?? now + 600;
  if (acceptDeadline <= now) throw new HttpError(400, "invalid_request", "acceptDeadline is in the past");
  const fee = parseUint(b.fee);
  if (fee === 0n) throw new HttpError(400, "invalid_request", "fee must be greater than zero");
  const req: SessionRequest = {
    modelHash, maxLatencyMs: b.maxLatencyMs, flops, confidential: b.confidential, fee, agent: b.agent, preferredMiner: b.preferredMiner,
    acceptDeadline: BigInt(acceptDeadline), requestCommitment,
  };
  const calls = b.viaVault
    ? [{ to: c.SpendVault, value: "0", description: "Post the session request from the spend vault", data: encodeFunctionData({ abi: abis.SpendVault, functionName: "postRequest", args: [b.agent, req] }) }]
    : [
        { to: c.InferenceToken, value: "0", description: "Allow the session escrow to take the fee", data: encodeFunctionData({ abi: abis.InferenceToken, functionName: "approve", args: [c.SessionEscrow, fee] }) },
        { to: c.SessionEscrow, value: "0", description: "Post the session request", data: encodeFunctionData({ abi: abis.SessionEscrow, functionName: "postRequest", args: [req] }) },
      ];
  return {
    chainId: deployment.chainId, requestCommitment, calls, relay: RELAY,
    sessionRequest: { ...req, flops: flops.toString(), fee: fee.toString(), acceptDeadline },
  };
}
