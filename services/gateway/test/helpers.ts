import http from "node:http";
import type { AddressInfo } from "node:net";
import { contractNames, getChain, type Deployment, type ModelConfig } from "@infer/config";
import { canonicalHash, requestAuthTypedData, toWire, type Hex } from "@infer/protocol";
import { hashTypedData, recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainSource, OnChainMiner, OpenRequest, Work } from "../src/chain.js";
import { buildApp, type AppOptions } from "../src/app.js";

// Well-known anvil keys.
export const buyer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
export const minerA = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
export const minerB = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
export const id = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
export const MODEL: ModelConfig = {
  modelId: "test-model", modelHash: id(0xabc), parameters: 1_000_000, contextLength: 4096, toolCalls: true,
  tolerance: { maxExpMismatches: 0, maxMantissaMean: 0, maxMantissaMedian: 0 }, demo: false, sourceUrl: null,
};
export const deployment: Deployment = {
  chainId: 31337, startBlock: 0, deployedAt: 0, dealTokens: [],
  contracts: Object.fromEntries(contractNames.map((n, i) => [n, `0x${(i + 1).toString(16).padStart(40, "0")}`])) as Deployment["contracts"],
};

export type Received = { method: string; path: string; body: any };
export async function fakeMiner(address: Hex, handler: (r: Received, res: http.ServerResponse) => void, info: object = {}) {
  const received: Received[] = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const r = { method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null };
    if (r.path === "/info") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ miner: address, demo: false, tier: "SOFT", models: [{ modelId: MODEL.modelId, modelHash: MODEL.modelHash, priceInPerM: "1", priceOutPerM: "2", contextLength: 4096, toolCalls: true }], ...info }));
    }
    received.push(r);
    handler(r, res);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, close: () => new Promise((ok) => (server.closeAllConnections(), server.close(ok))) };
}

export const onChain = (address: Hex, endpoint: string, over: Partial<OnChainMiner> = {}): OnChainMiner => ({
  address: address.toLowerCase() as Hex, endpoint, tier: "SOFT", state: "Active", active: true, frozen: false, capacityGn: 100n, load: 0n, lastSeen: 1n, registeredAt: 1_700_000_000,
  models: [{ modelHash: MODEL.modelHash, modelId: MODEL.modelId, priceInPerM: 1_000_000n, priceOutPerM: 2_000_000n }], ...over,
});
export class FakeChain implements ChainSource {
  list: OnChainMiner[] = [];
  open: OpenRequest[] = [];
  works = new Map<Hex, Work>();
  channel(n: number, miner: Hex, over: Partial<Work> = {}): Hex {
    this.works.set(id(n), { id: id(n), kind: "channel", miner, agent: buyer.address, signer: buyer.address, modelHash: MODEL.modelHash, open: true, nonce: 0n, ...over });
    return id(n);
  }
  miners = async () => this.list;
  miner = async (a: Hex) => this.list.find((m) => m.address === a.toLowerCase()) ?? null;
  openRequests = async () => this.open;
  work = async (i: Hex) => this.works.get(i) ?? null;
  verifyAuth: ChainSource["verifyAuth"] = (signer, auth, sig) => this.verifyTyped(signer, requestAuthTypedData({ chainId: 31337, contract: deployment.contracts.SpendVault }, auth), sig);
  verifyTyped: ChainSource["verifyTyped"] = async (signer, data, signature) => {
    hashTypedData(data);
    return (await recoverTypedDataAddress({ ...data, signature } as never).catch(() => "")) === signer;
  };
}
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
let nonce = 0n;
export async function signAuth(channelId: Hex, request: unknown, expiresIn = 60) {
  const n = ++nonce;
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  const signature = await buyer.signTypedData(requestAuthTypedData({ chainId: 31337, contract: deployment.contracts.SpendVault }, { channelId, bodyHash: canonicalHash(toWire(request)), nonce: n, expiresAt: BigInt(expiresAt) }));
  return { nonce: n.toString(), expiresAt, signature };
}
export const pay = async (channel: Hex, request: unknown) => ({ "x-infer-channel": channel, "x-infer-auth": b64(await signAuth(channel, request)) });
export { b64 };

export async function start(chain: FakeChain, env: Partial<AppOptions["env"]> = {}, opts: Partial<AppOptions> = {}) {
  return buildApp({
    chain, known: [MODEL], ...opts,
    env: { chain: getChain(31337), deployment, RATE_LIMIT_PER_MIN: 1000, MAX_BODY_BYTES: 1024 * 1024, UPSTREAM_TIMEOUT_MS: 3000, REFRESH_SECONDS: 60, ...env },
  });
}
export const INFER = { transcriptRoot: id(1), nextState: { channelId: id(1), nonce: "1", cumulativeAmount: "3", transcriptRoot: id(1), turnCount: 1 } };
export const COMPLETION = {
  id: "chatcmpl-abc123", object: "chat.completion", created: 1_700_000_000, model: MODEL.modelId,
  choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, logprobs: null, finish_reason: "stop" }],
  usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
};
const chunk = (delta: object, finish: string | null = null, extra: object = {}) => ({ id: "chatcmpl-abc123", object: "chat.completion.chunk", created: 1_700_000_000, model: MODEL.modelId, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
export const CHUNKS = [
  chunk({ role: "assistant", content: "" }), chunk({ content: "Let me " }), chunk({ content: "check." }),
  chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
  chunk({ tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "list", arguments: "{}" } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }),
  chunk({}, "tool_calls"),
  { ...chunk({}), choices: [], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } },
];
export function sendStream(res: http.ServerResponse, done = true) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of CHUNKS) res.write(`data: ${JSON.stringify(c)}\n\n`);
  if (!done) return res.end();
  res.write(`event: infer\ndata: ${JSON.stringify(INFER)}\n\n`);
  res.end("data: [DONE]\n\n");
}
export function sendJson(res: http.ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
