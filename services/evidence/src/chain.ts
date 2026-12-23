import type { Chain, PublicClient } from "viem";
import { createPublicClient, fallback, http, parseEventLogs, recoverTypedDataAddress } from "viem";
import { params } from "@infer/config";
import { abis, ChannelStatus, DisputeStatus, MinerState, sameHex, SessionStatus, uploadTypedData, ZERO_ADDRESS, ZERO_HASH, type Hex } from "@infer/protocol";
import type { Env } from "./env.js";

export type Upload = { contentHash: Hex; workId: Hex; expiresAt: bigint };
export type WorkRetention = { recorded: boolean; challengeDeadline: number; openDispute: boolean };
/** What the evidence service needs from the chain. Tests provide their own implementation. */
export interface EvidenceChain {
  /** Miner of a channel or accepted session, if that miner is registered. */
  minerOf(workId: Hex): Promise<Hex | null>;
  verifyUpload(miner: Hex, upload: Upload, signature: Hex): Promise<boolean>;
  /** Works whose on-chain evidence hash is `hash`. */
  committedWorks(hash: Hex): Promise<Hex[]>;
  retentionOf(workId: Hex): Promise<WorkRetention>;
  /** Latest block time in unix seconds. */
  now(): Promise<number>;
}

export function makeClient(chain: Chain, url: string, fallbackUrl?: string): PublicClient {
  const t = (u: string) => http(u, { batch: { batchSize: 50 }, timeout: 15_000 });
  return createPublicClient({ chain, transport: fallbackUrl ? fallback([t(url), t(fallbackUrl)]) : t(url) });
}

const MAX_RANGE = 10_000n;
export class ChainReader implements EvidenceChain {
  private next: bigint;
  private commits: { workId: Hex; hash: Hex; block: bigint }[] = [];
  private syncing: Promise<void> | null = null;
  constructor(private readonly client: PublicClient, private readonly env: Pick<Env, "deployment" | "startBlock" | "chain">) {
    this.next = env.startBlock;
  }
  private get c() {
    return this.env.deployment.contracts;
  }

  async minerOf(workId: Hex): Promise<Hex | null> {
    const [ch, se] = await Promise.all([
      this.client.readContract({ address: this.c.ComputeChannel, abi: abis.ComputeChannel, functionName: "channelOf", args: [workId] }),
      this.client.readContract({ address: this.c.SessionEscrow, abi: abis.SessionEscrow, functionName: "sessionOf", args: [workId] }),
    ]);
    const miner = ch[6] !== ChannelStatus.None ? ch[2] : se[1] !== SessionStatus.None ? se[2] : ZERO_ADDRESS;
    if (miner === ZERO_ADDRESS) return null;
    const state = await this.client.readContract({ address: this.c.MinerRegistry, abi: abis.MinerRegistry, functionName: "stateOf", args: [miner] });
    return state === MinerState.None ? null : miner;
  }

  async verifyUpload(miner: Hex, upload: Upload, signature: Hex): Promise<boolean> {
    const data = uploadTypedData({ chainId: this.env.chain.id, contract: this.c.EvidenceStore }, upload);
    try {
      if (sameHex(await recoverTypedDataAddress({ ...data, signature }), miner)) return true;
    } catch {
      // not a 65-byte ECDSA signature; a contract wallet may still accept it
    }
    if (!(await this.client.getCode({ address: miner }))) return false;
    return this.client.verifyTypedData({ ...data, address: miner, signature });
  }

  async committedWorks(hash: Hex): Promise<Hex[]> {
    this.syncing ??= this.sync().finally(() => {
      this.syncing = null;
    });
    await this.syncing;
    return this.commits.filter((x) => sameHex(x.hash, hash)).map((x) => x.workId);
  }
  /** The last `confirmDepth` blocks are read again each time so that a reorganisation corrects itself. */
  private async sync(): Promise<void> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    let from = this.next - BigInt(params.indexer.confirmDepth);
    if (from < this.env.startBlock) from = this.env.startBlock;
    this.commits = this.commits.filter((x) => x.block < from);
    this.next = from;
    let step = MAX_RANGE;
    while (from <= head) {
      const to = from + step - 1n > head ? head : from + step - 1n;
      try {
        const logs = await this.client.getLogs({ address: this.c.EvidenceStore, fromBlock: from, toBlock: to });
        for (const l of parseEventLogs({ abi: abis.EvidenceStore, eventName: "EvidenceCommitted", logs }))
          this.commits.push({ workId: l.args.workId, hash: l.args.evidenceHash, block: l.blockNumber });
      } catch (e) {
        if (step <= 16n) throw e;
        step /= 4n; // many RPC providers limit the range or the number of results
        continue;
      }
      from = to + 1n;
      this.next = from;
    }
  }

  async retentionOf(workId: Hex): Promise<WorkRetention> {
    const [recorded, dispute] = await Promise.all([
      this.client.readContract({ address: this.c.ProofRegistry, abi: abis.ProofRegistry, functionName: "exists", args: [workId] }),
      this.client.readContract({ address: this.c.DisputeManager, abi: abis.DisputeManager, functionName: "activeDisputeOf", args: [workId] }),
    ]);
    let openDispute = false;
    if (dispute !== ZERO_HASH)
      openDispute = (await this.client.readContract({ address: this.c.DisputeManager, abi: abis.DisputeManager, functionName: "disputeOf", args: [dispute] })).status !== DisputeStatus.Resolved;
    const deadline = recorded ? await this.client.readContract({ address: this.c.ProofRegistry, abi: abis.ProofRegistry, functionName: "challengeDeadlineOf", args: [workId] }) : 0n;
    return { recorded, challengeDeadline: Number(deadline), openDispute };
  }
  async now(): Promise<number> {
    return Number((await this.client.getBlock()).timestamp);
  }
}
