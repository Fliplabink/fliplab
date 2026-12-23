import type { Hex } from "./api-types.js";
import { hashTypedData } from "viem";
import type { ChannelState, RequestAuth, VerdictData, WorkResult } from "./types.js";
import { workResultHash } from "./transcript.js";

export const domainNames = {
  session: "infer/session/v1", channel: "infer/channel/v1", dispute: "infer/dispute/v1", evidence: "infer/evidence/v1",
  units: "infer/units/v1", gateway: "infer/gateway/v1", evidenceUpload: "infer/evidence-upload/v1", market: "infer/market/v1",
} as const;
export type DomainName = keyof typeof domainNames;
/** SPEC section 4. `contract` is the verifying contract of that row. */
export type Eip712Context = { chainId: number; contract: Hex };
export const protocolDomain = (name: DomainName, ctx: Eip712Context) =>
  ({ name: domainNames[name], version: "1", chainId: ctx.chainId, verifyingContract: ctx.contract }) as const;

export const eip712Types = {
  SessionResult: [
    { name: "sessionId", type: "bytes32" }, { name: "transcriptRoot", type: "bytes32" }, { name: "fingerprintCommitment", type: "bytes32" },
    { name: "evidenceHash", type: "bytes32" }, { name: "turns", type: "uint32" }, { name: "inputTokens", type: "uint64" },
    { name: "outputTokens", type: "uint64" }, { name: "flopsUsed", type: "uint256" },
  ],
  ChannelState: [
    { name: "channelId", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" },
    { name: "transcriptRoot", type: "bytes32" }, { name: "turnCount", type: "uint32" },
  ],
  ChannelClose: [
    { name: "channelId", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }, { name: "resultHash", type: "bytes32" },
  ],
  Verdict: [
    { name: "disputeId", type: "bytes32" }, { name: "workId", type: "bytes32" }, { name: "turnIndex", type: "uint32" },
    { name: "verdict", type: "uint8" }, { name: "round", type: "uint8" }, { name: "evidenceHash", type: "bytes32" }, { name: "reasonHash", type: "bytes32" },
  ],
  TranscriptLeaf: [{ name: "leaf", type: "bytes32" }],
  Unavailable: [{ name: "workId", type: "bytes32" }, { name: "deadline", type: "uint64" }],
  Delivery: [{ name: "redemptionId", type: "bytes32" }],
  RequestAuth: [
    { name: "channelId", type: "bytes32" }, { name: "bodyHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "expiresAt", type: "uint64" },
  ],
  Upload: [{ name: "contentHash", type: "bytes32" }, { name: "workId", type: "bytes32" }, { name: "expiresAt", type: "uint64" }],
  Message: [
    { name: "roomId", type: "bytes32" }, { name: "author", type: "address" }, { name: "kind", type: "string" },
    { name: "bodyHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "sentAt", type: "uint64" },
  ],
} as const;

// Each *TypedData function returns an object accepted by viem signTypedData / verifyTypedData / hashTypedData.
export const sessionResultTypedData = (ctx: Eip712Context, sessionId: Hex, r: WorkResult) => ({
  domain: protocolDomain("session", ctx), types: { SessionResult: eip712Types.SessionResult }, primaryType: "SessionResult" as const,
  message: {
    sessionId, transcriptRoot: r.transcriptRoot, fingerprintCommitment: r.fingerprintCommitment, evidenceHash: r.evidenceHash,
    turns: r.turns, inputTokens: r.inputTokens, outputTokens: r.outputTokens, flopsUsed: r.flopsUsed,
  },
});
export const channelStateTypedData = (ctx: Eip712Context, s: ChannelState) => ({
  domain: protocolDomain("channel", ctx), types: { ChannelState: eip712Types.ChannelState }, primaryType: "ChannelState" as const,
  message: { channelId: s.channelId, nonce: s.nonce, cumulativeAmount: s.cumulativeAmount, transcriptRoot: s.transcriptRoot, turnCount: s.turnCount },
});
export const channelCloseTypedData = (ctx: Eip712Context, channelId: Hex, nonce: bigint, cumulativeAmount: bigint, result: WorkResult) => ({
  domain: protocolDomain("channel", ctx), types: { ChannelClose: eip712Types.ChannelClose }, primaryType: "ChannelClose" as const,
  message: { channelId, nonce, cumulativeAmount, resultHash: workResultHash(result) },
});
export const verdictTypedData = (ctx: Eip712Context, v: VerdictData) => ({
  domain: protocolDomain("dispute", ctx), types: { Verdict: eip712Types.Verdict }, primaryType: "Verdict" as const, message: { ...v },
});
export const transcriptLeafTypedData = (ctx: Eip712Context, leaf: Hex) => ({
  domain: protocolDomain("dispute", ctx), types: { TranscriptLeaf: eip712Types.TranscriptLeaf }, primaryType: "TranscriptLeaf" as const, message: { leaf },
});
export const unavailableTypedData = (ctx: Eip712Context, workId: Hex, deadline: bigint) => ({
  domain: protocolDomain("evidence", ctx), types: { Unavailable: eip712Types.Unavailable }, primaryType: "Unavailable" as const, message: { workId, deadline },
});
export const deliveryTypedData = (ctx: Eip712Context, redemptionId: Hex) => ({
  domain: protocolDomain("units", ctx), types: { Delivery: eip712Types.Delivery }, primaryType: "Delivery" as const, message: { redemptionId },
});
export const requestAuthTypedData = (ctx: Eip712Context, a: RequestAuth) => ({
  domain: protocolDomain("gateway", ctx), types: { RequestAuth: eip712Types.RequestAuth }, primaryType: "RequestAuth" as const, message: { ...a },
});
export const uploadTypedData = (ctx: Eip712Context, u: { contentHash: Hex; workId: Hex; expiresAt: bigint }) => ({
  domain: protocolDomain("evidenceUpload", ctx), types: { Upload: eip712Types.Upload }, primaryType: "Upload" as const, message: { ...u },
});
export type MarketMessage = { roomId: Hex; author: Hex; kind: string; bodyHash: Hex; nonce: bigint; sentAt: bigint };
export const marketMessageTypedData = (ctx: Eip712Context, m: MarketMessage) => ({
  domain: protocolDomain("market", ctx), types: { Message: eip712Types.Message }, primaryType: "Message" as const, message: { ...m },
});

export const sessionResultDigest = (ctx: Eip712Context, sessionId: Hex, r: WorkResult): Hex => hashTypedData(sessionResultTypedData(ctx, sessionId, r));
export const channelStateDigest = (ctx: Eip712Context, s: ChannelState): Hex => hashTypedData(channelStateTypedData(ctx, s));
export const channelCloseDigest = (ctx: Eip712Context, channelId: Hex, nonce: bigint, cumulativeAmount: bigint, r: WorkResult): Hex => hashTypedData(channelCloseTypedData(ctx, channelId, nonce, cumulativeAmount, r));
export const verdictDigest = (ctx: Eip712Context, v: VerdictData): Hex => hashTypedData(verdictTypedData(ctx, v));
export const transcriptLeafDigest = (ctx: Eip712Context, leaf: Hex): Hex => hashTypedData(transcriptLeafTypedData(ctx, leaf));
export const unavailableDigest = (ctx: Eip712Context, workId: Hex, deadline: bigint): Hex => hashTypedData(unavailableTypedData(ctx, workId, deadline));
export const deliveryDigest = (ctx: Eip712Context, redemptionId: Hex): Hex => hashTypedData(deliveryTypedData(ctx, redemptionId));
export const requestAuthDigest = (ctx: Eip712Context, a: RequestAuth): Hex => hashTypedData(requestAuthTypedData(ctx, a));
export const uploadDigest = (ctx: Eip712Context, u: { contentHash: Hex; workId: Hex; expiresAt: bigint }): Hex => hashTypedData(uploadTypedData(ctx, u));
export const marketMessageDigest = (ctx: Eip712Context, m: MarketMessage): Hex => hashTypedData(marketMessageTypedData(ctx, m));
