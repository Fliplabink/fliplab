import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  base64Encode, buildEvidence, canonicalHash, channelCloseTypedData, channelStateFromJson, channelStateToJson, channelStateTypedData, entryToJson, estimateFlops, fingerprintCommitment, fingerprintHash,
  requestAuthTypedData, requestHash, responseHash, sessionResultTypedData, transcriptLeaf, transcriptRoot, turnCost, turnRequest, turnResponse, workResultFromJson, workResultToJson, ZERO_HASH,
  type ChannelState, type EvidenceTurnInput, type Hex, type TranscriptEntry, type WorkResult,
} from "@infer/protocol";
import type { LocalAccount } from "viem";
import type { InferClient } from "../../src/client.js";

type Work = { entries: TranscriptEntry[]; turns: EvidenceTurnInput[]; signed: { state: ChannelState; signature: Hex } | null; next: ChannelState | null; lastNonce: bigint };
export type Reply = { content: string; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] };
export type StandInMiner = {
  url: string; close(): Promise<void>; requests: Record<string, any>[]; states: number; evidence: Map<string, Uint8Array>;
  /** Changes the `infer` object before it is sent, to test that buyers notice. */
  tamper: ((infer: any) => void) | null; offline: boolean; /** Submits an agreed close itself, as the real node does. */ settles: boolean; answer: (request: Record<string, any>) => Reply;
};
const PARAMETERS = 1_000_000n;

/** A miner that follows SPEC section 13 with canned answers instead of a model. For tests only. */
export async function startMiner(o: { account: LocalAccount; client: InferClient; modelId: string; modelHash: Hex; priceInPerM: bigint; priceOutPerM: bigint }): Promise<StandInMiner> {
  const work = new Map<string, Work>();
  const evidence = new Map<string, Uint8Array>();
  const get = (id: string) => work.get(id) ?? work.set(id, { entries: [], turns: [], signed: null, next: null, lastNonce: 0n }).get(id)!;
  const pub = o.client.contracts.public;
  const vault = o.client.contracts.ctx("SpendVault");
  const channelCtx = o.client.contracts.ctx("ComputeChannel");

  const result = (id: Hex, w: Work, modelId = o.modelId): WorkResult => {
    if (w.entries.length === 0) return { transcriptRoot: ZERO_HASH, fingerprintCommitment: ZERO_HASH, evidenceHash: ZERO_HASH, turns: 0, inputTokens: 0n, outputTokens: 0n, flopsUsed: 0n };
    const bundle = buildEvidence({ workId: id, modelHash: o.modelHash, modelId, miner: o.account.address, agent: w.entries[0]!.agent, turns: w.turns });
    evidence.set(bundle.hash.slice(2), bundle.bytes);
    const sum = (k: "inputTokens" | "outputTokens") => w.entries.reduce((s, e) => s + e[k], 0n);
    return {
      transcriptRoot: transcriptRoot(w.entries.map(transcriptLeaf)), fingerprintCommitment: fingerprintCommitment(w.entries.map((e) => e.fingerprintHash)), evidenceHash: bundle.hash,
      turns: w.entries.length, inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), flopsUsed: estimateFlops(PARAMETERS, sum("inputTokens"), sum("outputTokens")),
    };
  };
  const acceptState = async (w: Work, signer: Hex, body: any): Promise<boolean> => {
    const state = channelStateFromJson(body.state);
    const ok = await pub.verifyTypedData({ address: signer, signature: body.signature, ...channelStateTypedData(channelCtx, state) } as never);
    const expected = w.next ?? { channelId: state.channelId, nonce: 0n, cumulativeAmount: 0n, transcriptRoot: ZERO_HASH, turnCount: 0 };
    if (!ok || JSON.stringify(channelStateToJson(state)).toLowerCase() !== JSON.stringify(channelStateToJson(expected)).toLowerCase()) return false;
    w.signed = { state, signature: body.signature };
    return true;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const refuse = (status: number, code: string, message: string, extra = {}) => send(status, { error: { code, message }, ...extra });
    if (self.offline) return refuse(503, "offline", "Offline");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const [, kind, id, action] = req.url!.split("/") as [string, string, Hex, string];
    if (kind === "evidence") {
      const b = evidence.get(id);
      if (!b) return refuse(404, "not_found", "No such evidence");
      res.writeHead(200, { "content-length": b.length });
      return void res.end(b);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const w = get(id);
    if (kind === "sessions" && action === "cosign") {
      const r = workResultFromJson(body.result);
      const minerSig = await o.account.signTypedData(sessionResultTypedData(o.client.contracts.ctx("SessionEscrow"), id, r));
      const tx = await o.client.sessions.submitResult(id, r, body.agentSig, minerSig);
      return send(200, { txHash: tx.hash });
    }
    let agent: Hex, signer: Hex, fee: bigint | null = null, deposit = 0n;
    if (kind === "channels") {
      const c = await o.client.channels.get(id);
      ({ agent, signer, deposit } = c);
      if (c.status !== "Open") return refuse(409, "channel_closed", "Not open");
    } else {
      const s = await o.client.sessions.get(id);
      agent = s.request.agent;
      signer = s.signer;
      fee = s.request.fee;
      if (canonicalHash(body.request) !== s.request.requestCommitment) return refuse(400, "wrong_request", "Commitment differs");
    }
    if (action === "state") {
      self.states++;
      return (await acceptState(w, signer, body)) ? send(204) : refuse(400, "bad_state", "State does not match");
    }
    if (action === "close") {
      if (!(await acceptState(w, signer, body))) return refuse(400, "bad_state", "State does not match");
      const r = result(id, w);
      const minerSig = await o.account.signTypedData(channelCloseTypedData(channelCtx, id, w.signed!.state.nonce, w.signed!.state.cumulativeAmount, r));
      if (self.settles) setTimeout(() => void o.client.channels.closeCooperative(w.signed!.state, r, body.signature, minerSig).catch(() => undefined), 200);
      return send(200, { state: body.state, result: workResultToJson(r), agentSig: body.signature, minerSig });
    }
    const { request, auth } = body;
    self.requests.push(request);
    const authData = { channelId: id, bodyHash: canonicalHash(request), nonce: BigInt(auth.nonce), expiresAt: BigInt(auth.expiresAt) };
    if (authData.nonce <= w.lastNonce || !(await pub.verifyTypedData({ address: signer, signature: auth.signature, ...requestAuthTypedData(vault, authData) } as never)))
      return refuse(401, "invalid_signature", "Bad auth");
    w.lastNonce = authData.nonce;
    if (body.state) await acceptState(w, signer, body.state);
    if (w.next && w.signed?.state.nonce !== w.next.nonce) return refuse(402, "payment_required", "Earlier turns are not paid", { infer: { nextState: channelStateToJson(w.next) } });

    const canonical = turnRequest(request);
    const promptTokens = canonical.messages.flatMap((m) => m.content.split(/\s+/)).map((_, i) => i + 1);
    const before = w.entries.at(-1)?.cumulativeAmount ?? 0n;
    if (fee === null && before + turnCost(promptTokens.length, canonical.max_tokens, o.priceInPerM, o.priceOutPerM) > deposit)
      return refuse(402, "payment_required", "The deposit does not cover this turn");
    const reply = self.answer(request);
    const tokens = (reply.content || "call").split(/\s+/).slice(0, canonical.max_tokens).map((_, i) => 100 + i);
    const fp = new Uint8Array(258 * Math.ceil(tokens.length / 32)).map((_, i) => (i * 7 + w.entries.length) % 256);
    const finish = reply.tool_calls ? "tool_calls" : "stop";
    const response = turnResponse({ content: reply.content, finishReason: finish, tokens, ...(reply.tool_calls ? { toolCalls: reply.tool_calls } : {}) });
    const entry: TranscriptEntry = {
      sessionId: id, turnIndex: BigInt(w.entries.length), requestHash: requestHash(canonical), responseHash: responseHash(response), fingerprintHash: fingerprintHash(fp),
      inputTokens: BigInt(promptTokens.length), outputTokens: BigInt(tokens.length), cumulativeAmount: fee ?? before + turnCost(promptTokens.length, tokens.length, o.priceInPerM, o.priceOutPerM),
      miner: o.account.address, agent,
    };
    w.entries.push(entry);
    w.turns.push({ turnIndex: w.turns.length, request: canonical, response, promptTokens, fingerprints: fp, inputTokens: promptTokens.length, outputTokens: tokens.length, cumulativeAmount: entry.cumulativeAmount });
    const root = transcriptRoot(w.entries.map(transcriptLeaf));
    w.next = { channelId: id, nonce: BigInt(w.entries.length), cumulativeAmount: entry.cumulativeAmount, transcriptRoot: root, turnCount: w.entries.length };
    const infer = { turn: entryToJson(entry), fingerprints: base64Encode(fp), transcriptRoot: root, nextState: channelStateToJson(w.next), resultPreview: workResultToJson(result(id, w)), request: canonical, response };
    self.tamper?.(infer);
    const usage = { prompt_tokens: promptTokens.length, completion_tokens: tokens.length };
    if (!request.stream) {
      return send(200, { id: "r", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: reply.content, ...(reply.tool_calls ? { tool_calls: reply.tool_calls } : {}) }, finish_reason: finish }], usage, infer });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    chunk({ role: "assistant", content: "" });
    for (const part of reply.content.match(/.{1,7}/gsu) ?? []) chunk({ content: part });
    reply.tool_calls?.forEach((t, index) => {
      chunk({ tool_calls: [{ index, id: t.id, type: "function", function: { name: t.function.name, arguments: "" } }] });
      for (const part of t.function.arguments.match(/.{1,5}/gsu) ?? []) chunk({ tool_calls: [{ index, function: { arguments: part } }] });
    });
    chunk({}, finish);
    res.write(`event: infer\ndata: ${JSON.stringify(infer)}\n\n`);
    res.end("data: [DONE]\n\n");
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({ error: { code: "internal", message: String(e) } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const self: StandInMiner = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests: [], states: 0, evidence, tamper: null, offline: false, settles: true,
    answer: () => ({ content: "Hello from the test miner" }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
  return self;
}
