import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseEther, type Hex } from "viem";
import { buildRewardTree } from "@infer/protocol";
import { ChannelSession, InferClient, SessionFlow, decodeError, signerFromAccount } from "../src/index.js";
import { FileChannelStore } from "../src/node.js";
import { params } from "@infer/config";
import { ampleStake, anvilKeys, startChain, type TestChain } from "./support/chain.js";
import { startMiner, type StandInMiner } from "./support/miner.js";

const T = 10n ** 18n;
const modelId = "test/model";
const modelHash = `0x${"5a".repeat(32)}` as Hex;
let chain: TestChain;
let miner: StandInMiner;
let owner: InferClient;
let agent: InferClient;
let minerClient: InferClient;
const agentAccount = privateKeyToAccount(anvilKeys[2]);
const minerAccount = privateKeyToAccount(anvilKeys[1]);
const dir = mkdtempSync(path.join(tmpdir(), "infer-store-"));
const store = new FileChannelStore(path.join(dir, "channels"));
const clientFor = (key: Hex, evidenceUrl?: string) => new InferClient({ chain: chain.chain, deployment: chain.deployment, rpcUrls: [chain.rpcUrl], walletClient: chain.wallet(key) as never, ...(evidenceUrl ? { evidenceUrl } : {}) });
const expiry = async () => (await agent.contracts.public.getBlock()).timestamp + 86_400n;
const ask = (content: string, extra = {}) => ({ messages: [{ role: "user", content }], max_tokens: 50, temperature: 0.7, ...extra });

beforeAll(async () => {
  chain = await startChain();
  owner = clientFor(anvilKeys[0]);
  minerClient = clientFor(anvilKeys[1]);
  miner = await startMiner({ account: minerAccount, client: minerClient, modelId, modelHash, priceInPerM: 2n * T, priceOutPerM: 6n * T });
  agent = clientFor(anvilKeys[2], miner.url);
  const stake = await ampleStake(owner, 10n);
  await owner.token.transfer(minerAccount.address, stake + 1_000n * T);
  await owner.token.transfer(agentAccount.address, (await owner.disputes.bond()) + 1_000n * T);
  await minerClient.registry.register({ endpoint: miner.url, models: [{ modelHash, modelId, priceInPerM: 2n * T, priceOutPerM: 6n * T }], tier: "SOFT", capacityGn: 10n, stake });
}, 180_000);
afterAll(async () => {
  await miner?.close();
  await chain?.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  miner.tamper = null;
  miner.offline = false;
  miner.answer = () => ({ content: "Hello from the test miner" });
});

describe("channels against the real contracts", () => {
  const opts = () => ({ client: agent, signer: signerFromAccount(agentAccount), store });

  it("opens, runs several turns, survives a restart, tops up and closes together", async () => {
    let s = await ChannelSession.open(opts(), { miner: minerAccount.address, modelId, deposit: T, expiry: await expiry() });
    expect(statSync(path.join(dir, "channels", `${s.id}.json`)).mode & 0o777).toBe(0o600);
    const one = await s.turn(ask("say hello"));
    expect(one.content).toBe("Hello from the test miner");
    expect(one.stateDelivered && one.turn.responseChecked).toBe(true);
    expect(one.turn.cost).toBe((2n * 2n * T + 5n * 6n * T) / 1_000_000n);

    s = await ChannelSession.resume(opts(), s.id);
    miner.answer = () => ({ content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"src"}' } }] });
    let chunks = 0;
    const two = await s.turn(ask("list files", { stream: true, tools: [{ type: "function", function: { name: "ls" } }] }), { onChunk: () => chunks++ });
    expect(chunks).toBeGreaterThan(3);
    expect(two.toolCalls).toEqual([{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"src"}' } }]);
    expect(two.finishReason).toBe("tool_calls");
    await s.topUp(T);
    expect(s.deposit).toBe(2n * T);

    const before = await agent.token.balanceOf(agentAccount.address);
    const closed = await s.close();
    expect(closed.cooperative, closed.note ?? "").toBe(true);
    expect(closed.status).toBe("Settled");
    expect((await agent.token.balanceOf(agentAccount.address)) - before).toBe(2n * T - closed.paid);
    const proof = await agent.proofs.get(s.id);
    expect([proof.result.turns, proof.coSigned, proof.isChannel]).toEqual([2, true, true]);
    const report = await agent.proofs.checkEvidence(s.id);
    expect(report.problems).toEqual([]);
    await expect(s.turn(ask("again"))).rejects.toThrow(/closed/);
    expect((await agent.earnings.get(s.id)).gross).toBe(closed.paid);

    // The paying buyer disputes without a bond.
    const d = await agent.disputes.open({ workId: s.id, turnIndex: 1, claim: "WrongModel" });
    expect(d.bond).toBe(0n);
    const dispute = await agent.disputes.get(d.disputeId);
    expect([dispute.status, dispute.claim, dispute.turnIndex]).toEqual(["AwaitingResponse", "WrongModel", 1]);
    const leaves = report.leaves;
    const { merkleProof } = await import("@infer/protocol");
    await minerClient.disputes.respond({
      disputeId: d.disputeId, entry: report.entries[1]!, proof: merkleProof(leaves, 1), signer: signerFromAccount(minerAccount),
    });
    expect((await agent.disputes.get(d.disputeId)).status).toBe("AwaitingVerdict");
  });

  it("signs nothing when the miner's figures are wrong", async () => {
    const s = await ChannelSession.open(opts(), { miner: minerAccount.address, modelId, deposit: 5n * T, expiry: await expiry() });
    const cases: [RegExp, (i: any) => void][] = [
      [/higher than the listed price/, (i) => { i.turn.cumulativeAmount = "999999999999999999"; i.nextState.cumulativeAmount = "999999999999999999"; }],
      [/different amount/, (i) => { i.nextState.cumulativeAmount = "5"; }],
      [/transcript root/, (i) => { i.transcriptRoot = `0x${"11".repeat(32)}`; }],
      [/recorded request differs/, (i) => { i.turn.requestHash = `0x${"11".repeat(32)}`; }],
      [/recorded answer differs/, (i) => { i.response.tokens = i.response.tokens.map((t: number) => t + 1); }],
      [/output token ids/, (i) => { delete i.response; }],
      [/fingerprints do not cover/, (i) => { i.fingerprints = ""; }],
      [/input token count is not possible/, (i) => { i.turn.inputTokens = 5_000_000; }],
      [/malformed/, (i) => { delete i.nextState; }],
    ];
    for (const [message, tamper] of cases) {
      const fresh = await ChannelSession.open(opts(), { miner: minerAccount.address, modelId, deposit: T, expiry: await expiry() });
      miner.tamper = tamper;
      const states = miner.states;
      await expect(fresh.turn(ask("say hello"))).rejects.toThrow(message);
      expect(fresh.info.stateSignature).toBeNull();
      expect(miner.states).toBe(states);
    }
    // An unused channel closes with a full refund.
    miner.tamper = null;
    const before = await agent.token.balanceOf(agentAccount.address);
    const c = await s.close();
    expect([c.status, c.cooperative], c.note ?? "").toEqual(["Refunded", true]);
    expect((await agent.token.balanceOf(agentAccount.address)) - before).toBe(5n * T);
  });

  it("submits the agreed close itself when the miner does not, and that settles at once", async () => {
    const s = await ChannelSession.open(opts(), { miner: minerAccount.address, modelId, deposit: T, expiry: await expiry() });
    await s.turn(ask("say hello"));
    miner.settles = false;
    const c = await s.close({ minerSubmitMs: 500 });
    miner.settles = true;
    expect([c.status, c.cooperative], c.note ?? "").toEqual(["Settled", true]);
    expect(c.closingUntil).toBeNull();
    expect((await agent.channels.get(s.id)).status).toBe("Settled");
    expect((await agent.proofs.get(s.id)).result.turns).toBe(1);
  });

  it("closes from the buyer's side when the miner is gone", async () => {
    const s = await ChannelSession.open(opts(), { miner: minerAccount.address, modelId, deposit: T, expiry: await expiry() });
    await s.turn(ask("say hello"));
    miner.offline = true;
    const c = await s.close({ timeoutMs: 2000 });
    expect([c.status, c.cooperative]).toEqual(["Closing", false]);
    expect(decodeError(await s.finishClose().catch((e) => e)).message).toMatch(/challenge period is still running until/);
    await chain.warp(86_401);
    await s.finishClose();
    expect((await agent.channels.get(s.id)).status).toBe("Refunded");
  });

  it("opens from a SpendVault with a session key inside its limits", async () => {
    const key = generatePrivateKey();
    const session = privateKeyToAccount(key);
    await agent.contracts.public.waitForTransactionReceipt({ hash: await chain.wallet(anvilKeys[0]).sendTransaction({ to: session.address, value: parseEther("1") } as never) });
    await agent.spendVault.deposit(20n * T);
    await agent.spendVault.setDelegate(session.address, { totalBudget: 5n * T, perChannelCap: 2n * T, perDayCap: 5n * T, expiry: (await expiry()) + 1000n, models: [modelHash] });
    const delegate = clientFor(key, miner.url);
    const o = { client: delegate, signer: signerFromAccount(session), store };
    const s = await ChannelSession.open(o, { miner: minerAccount.address, modelId, deposit: T, expiry: await expiry(), owner: agentAccount.address });
    expect((await delegate.channels.get(s.id)).agent).toBe(agentAccount.address);
    await s.turn(ask("say hello"));
    await s.topUp(T);
    const err = decodeError(await s.topUp(T).catch((e) => e));
    expect(err.name).toBe("OverChannelCap");
    expect(err.message).toBe("The channel would hold 3 tokens, more than the limit of 2 per channel.");
    const closed = await s.close();
    expect(closed.cooperative, closed.note ?? "").toBe(true);
    expect(await agent.spendVault.balanceOf(agentAccount.address)).toBe(20n * T - closed.paid);
  });
});

it("runs a paid session end to end", async () => {
  const flow = new SessionFlow({ client: agent, signer: signerFromAccount(agentAccount) });
  const posted = await flow.post({ modelId, modelHash, request: ask("one question"), fee: 3n * T, flops: 10n ** 12n, maxLatencyMs: 60_000, acceptDeadline: (await expiry()) - 80_000n });
  await minerClient.sessions.accept(posted.sessionId);
  expect((await flow.waitForAccept(posted.sessionId)).miner).toBe(minerAccount.address);
  const r = await flow.run(posted);
  expect(r.txHash).toMatch(/^0x/);
  expect((await agent.sessions.get(posted.sessionId)).status).toBe("Submitted");
  await agent.sessions.confirm(posted.sessionId);
  expect((await agent.sessions.get(posted.sessionId)).status).toBe("Settled");
  expect((await agent.proofs.checkEvidence(posted.sessionId)).problems).toEqual([]);
});

it("staking, deals, units, rewards", async () => {
  await agent.staking.stake(100n * T);
  expect((await agent.staking.get(agentAccount.address)).staked).toBe(100n * T);
  const { preimage, hashlock } = agent.hashlock.newSecret();
  const now = (await agent.contracts.public.getBlock()).timestamp;
  const lock = await agent.hashlock.lock({ token: chain.deployment.contracts.InferenceToken, amount: T, recipient: minerAccount.address, hashlock, timeout: now + 7200n });
  expect(decodeError(await minerClient.hashlock.claim(lock.id, `0x${"00".repeat(32)}`).catch((e) => e)).message).toBe("The secret does not match the hash lock.");
  await minerClient.hashlock.claim(lock.id, preimage);
  expect((await agent.hashlock.get(lock.id)).state).toBe("claimed");
  const r = await minerClient.units.createReservation({ modelHash, flopsPerHour: 1000n, start: now + 60n, end: now + 7200n, pricePerUnit: T, bondPerUnit: T, units: 5n });
  await agent.units.buy(r.id, 2n);
  expect(await agent.units.balanceOf(agentAccount.address, r.id)).toBe(2n);
  await chain.warp(120);
  const red = await agent.units.redeem(r.id, 1n, `0x${"77".repeat(32)}`);
  const sig = await agent.units.signDelivery(signerFromAccount(agentAccount), red.redemptionId);
  await minerClient.units.confirmDelivery(red.redemptionId, sig);

  await owner.rewards.fund(10n * params.reward.dailyRelease0);
  const share = params.reward.dailyRelease0 / 100n;
  const epoch = (await owner.rewards.overview()).currentEpoch;
  await chain.warp(86_400);
  await owner.rewards.release();
  const tree = buildRewardTree(epoch, [{ account: agentAccount.address, amount: 7n * share }, { account: minerAccount.address, amount: 9n * share }]);
  await owner.contracts.write("RewardReserve", "postRoot", [epoch, tree.root, tree.total, ""]);
  const mine = tree.claims.find((c) => c.account === agentAccount.address)!;
  expect(decodeError(await agent.rewards.claim({ epoch, ...mine }).catch((e) => e)).message).toMatch(/cannot be claimed yet/);
  await chain.warp(2 * 86_400 + 1);
  await agent.rewards.claim({ epoch, ...mine });
  expect(await agent.rewards.isClaimed(epoch, agentAccount.address)).toBe(true);
});
