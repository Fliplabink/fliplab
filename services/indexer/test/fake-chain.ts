import { contractNames, params, type ContractName, type Deployment } from "@infer/config";
import { encodeAbiParameters, encodeEventTopics, keccak256, toHex, type Abi, type AbiEvent, type Hex } from "viem";
import { contractAbis, type ChainClient } from "../src/index.js";

export const deployment: Deployment = {
  chainId: 31337, startBlock: 1, deployedAt: 1_700_000_000, dealTokens: [],
  contracts: Object.fromEntries(contractNames.map((n, i) => [n, `0x${(0xc000 + i).toString(16).padStart(40, "0")}`])) as Deployment["contracts"],
};
export const acct = (n: number): Hex => `0x${n.toString(16).padStart(40, "0")}`;
export const id = (n: number | string): Hex => keccak256(toHex(`id:${n}`));
export const DAY = 86400;

type Ev = { contract: ContractName; name: string; args: Record<string, unknown> };
type FakeBlock = { number: bigint; hash: Hex; timestamp: bigint; events: Ev[] };

/** An in-memory chain that answers the three calls the indexer makes, with real ABI-encoded logs. */
export class FakeChain {
  blocks: FakeBlock[] = [];
  salt = 0;
  maxRange = Infinity;
  calls = { getLogs: 0, getBlock: 0 };
  onGetLogs: (() => void) | null = null;
  constructor(public time = 1_700_000_000) { this.mine(); }

  mine(events: Ev[] = [], dt = 12): number {
    if (this.blocks.length) this.time += dt;
    const number = BigInt(this.blocks.length);
    this.blocks.push({ number, timestamp: BigInt(this.time), hash: keccak256(toHex(`${this.salt}:${number}:${this.blocks.at(-1)?.hash}:${events.length}`)), events });
    return Number(number);
  }
  emit(contract: ContractName, name: string, args: Record<string, unknown>, dt = 12) { return this.mine([{ contract, name, args }], dt); }
  /** Drops every block above `n`; new blocks get different hashes. */
  reorg(n: number) { this.blocks.length = n + 1; this.salt++; this.time = Number(this.blocks[n]!.timestamp); }

  #log(b: FakeBlock, e: Ev, logIndex: number) {
    const abi = contractAbis[e.contract] as Abi;
    const item = abi.find((x) => x.type === "event" && x.name === e.name) as AbiEvent | undefined;
    if (!item) throw new Error(`No event ${e.contract}.${e.name}`);
    const topics = encodeEventTopics({ abi: [item], eventName: e.name, args: e.args } as never);
    const rest = item.inputs.filter((i) => !i.indexed);
    for (const i of item.inputs) if (e.args[i.name!] === undefined) throw new Error(`${e.name} needs ${i.name}`);
    return {
      address: deployment.contracts[e.contract], topics, data: encodeAbiParameters(rest as never, rest.map((i) => e.args[i.name!]) as never),
      blockNumber: b.number, blockHash: b.hash, logIndex, transactionHash: keccak256(toHex(`${b.hash}:${logIndex}`)), transactionIndex: 0, removed: false,
    };
  }
  get client(): ChainClient {
    return {
      chain: { id: 31337 },
      getBlock: async (q: { blockNumber?: bigint }) => {
        this.calls.getBlock++;
        const b = q.blockNumber === undefined ? this.blocks.at(-1) : this.blocks[Number(q.blockNumber)];
        if (!b) throw new Error("Block not found");
        return b;
      },
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        this.calls.getLogs++;
        if (toBlock - fromBlock + 1n > this.maxRange) throw new Error("query exceeds max block range");
        const out = this.blocks.slice(Number(fromBlock), Number(toBlock) + 1).flatMap((b) => b.events.map((e, i) => this.#log(b, e, i)));
        this.onGetLogs?.();
        return out;
      },
    } as unknown as ChainClient;
  }
}

export const E18 = 10n ** 18n;
export const MODEL = id("model");
export function registerMiner(c: FakeChain, miner: Hex, over: Record<string, unknown> = {}) {
  c.mine([
    { contract: "MinerRegistry", name: "MinerRegistered", args: { miner, endpoint: `https://m${BigInt(miner)}.example`, tier: 0, capacityGn: 5n, stake: 10_000n * E18, ...over } },
    { contract: "MinerRegistry", name: "ModelListed", args: { miner, modelHash: MODEL, modelId: "org/model-a", priceInPerM: 2n * E18, priceOutPerM: 4n * E18 } },
  ]);
}
export function openChannel(c: FakeChain, channelId: Hex, agent: Hex, miner: Hex, deposit = 100n * E18) {
  c.emit("ComputeChannel", "ChannelOpened", { channelId, agent, miner, signer: agent, modelHash: MODEL, deposit, expiry: BigInt(c.time + 5 * DAY) });
}
/** Proof, split and settlement in one block, as closeCooperative emits them. */
export function settleChannel(c: FakeChain, channelId: Hex, agent: Hex, miner: Hex, paid = 10n * E18, over: Record<string, unknown> = {}) {
  const deadline = BigInt(c.time + 12 + params.dispute.challengeWindow);
  const audit = paid / 100n;
  const network = (paid * 14n) / 100n;
  c.mine([
    { contract: "ProofRegistry", name: "ProofRecorded", args: {
      workId: channelId, miner, agent, transcriptRoot: id("root"), fingerprintCommitment: id("fp"), evidenceHash: id("ev"), turns: 3,
      inputTokens: 100n, outputTokens: 50n, flopsUsed: 1_000_000n, challengeDeadline: deadline, coSigned: true, isChannel: true, ...over } },
    { contract: "EvidenceStore", name: "EvidenceCommitted", args: { workId: channelId, evidenceHash: id("ev"), miner } },
    { contract: "EarningsVault", name: "PaymentSplit", args: { workId: channelId, miner, agent, amount: paid, minerShare: paid - audit - network, auditShare: audit, networkShare: network, releasableAt: deadline } },
    { contract: "ComputeChannel", name: "ChannelSettled", args: { channelId, paid, refunded: 100n * E18 - paid, minerShare: paid - audit - network, auditShare: audit, networkShare: network } },
  ]);
}
