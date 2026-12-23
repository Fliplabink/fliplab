import type { Chain, PublicClient, TypedDataDefinition } from "viem";
import { createPublicClient, fallback, http, parseEventLogs, recoverTypedDataAddress } from "viem";
import { params } from "@infer/config";
import { abis, ChannelStatus, enumName, MinerState, requestAuthTypedData, SessionStatus, ZERO_ADDRESS, type Hex, type RequestAuth } from "@infer/protocol";
import type { Env } from "./env.js";

export type OnChainModel = { modelHash: Hex; modelId: string; priceInPerM: bigint; priceOutPerM: bigint };
export type OnChainMiner = {
  address: Hex; endpoint: string; tier: "SOFT" | "HARD"; state: "Active" | "Unstaking" | "Ejected"; active: boolean; frozen: boolean;
  capacityGn: bigint; load: bigint; lastSeen: bigint; registeredAt: number; models: OnChainModel[];
};
export type OpenRequest = {
  sessionId: Hex; agent: Hex; preferredMiner: Hex; modelHash: Hex; maxLatencyMs: number; flops: bigint; confidential: boolean;
  fee: bigint; acceptDeadline: bigint; requestCommitment: Hex; block: bigint;
};
export type Work = { id: Hex; kind: "channel" | "session"; miner: Hex; agent: Hex; signer: Hex; modelHash: Hex; open: boolean; nonce: bigint };

/** Everything the gateway needs from the chain. Tests provide their own implementation. */
export interface ChainSource {
  miners(): Promise<OnChainMiner[]>;
  miner(address: Hex): Promise<OnChainMiner | null>;
  openRequests(): Promise<OpenRequest[]>;
  work(id: Hex): Promise<Work | null>;
  verifyAuth(signer: Hex, auth: RequestAuth, signature: Hex): Promise<boolean>;
  verifyTyped(signer: Hex, data: TypedDataDefinition, signature: Hex): Promise<boolean>;
}

export function makeClient(chain: Chain, url: string, fallbackUrl?: string): PublicClient {
  const t = (u: string) => http(u, { batch: { batchSize: 50 }, timeout: 15_000 });
  return createPublicClient({ chain, transport: fallbackUrl ? fallback([t(url), t(fallbackUrl)]) : t(url) });
}

const MAX_RANGE = 10_000n;
type Seen = { block: bigint };

export class ChainReader implements ChainSource {
  private next: bigint;
  private registered = new Map<Hex, Seen & { at: number }>();
  private requested = new Map<Hex, OpenRequest>();
  private closed = new Map<Hex, Seen>();
  private syncing: Promise<void> | null = null;
  private syncedAt = 0;
  private works = new Map<Hex, { at: number; value: Work }>();

  constructor(private readonly client: PublicClient, private readonly env: Pick<Env, "deployment" | "startBlock" | "chain">) {
    this.next = env.startBlock;
  }
  private get c() {
    return this.env.deployment.contracts;
  }

  /** Reads new logs. The last `confirmDepth` blocks are read again each time so that a reorganisation corrects itself. */
  sync(maxAgeMs = 2000): Promise<void> {
    if (this.syncing) return this.syncing;
    if (Date.now() - this.syncedAt < maxAgeMs) return Promise.resolve();
    this.syncing = this.pull().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async pull(): Promise<void> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    let from = this.next - BigInt(params.indexer.confirmDepth);
    if (from < this.env.startBlock) from = this.env.startBlock;
    for (const m of [this.registered, this.requested, this.closed] as Map<Hex, Seen>[]) for (const [k, v] of m) if (v.block >= from) m.delete(k);
    let step = MAX_RANGE;
    while (from <= head) {
      const to = from + step - 1n > head ? head : from + step - 1n;
      let logs;
      try {
        logs = await this.client.getLogs({ address: [this.c.MinerRegistry, this.c.SessionEscrow], fromBlock: from, toBlock: to });
      } catch (e) {
        if (step <= 16n) throw e;
        step /= 4n; // many RPC providers limit the range or the number of results
        continue;
      }
      for (const l of parseEventLogs({ abi: [...abis.MinerRegistry, ...abis.SessionEscrow], logs })) {
        const block = l.blockNumber;
        if (l.eventName === "MinerRegistered") {
          const miner = l.args.miner.toLowerCase() as Hex;
          if (!this.registered.has(miner)) this.registered.set(miner, { block, at: Number((await this.client.getBlock({ blockNumber: block })).timestamp) });
        } else if (l.eventName === "SessionRequested") {
          this.requested.set(l.args.sessionId, { ...l.args, block });
        } else if (l.eventName === "SessionAccepted" || l.eventName === "SessionCancelled" || l.eventName === "SessionTimedOut") {
          this.closed.set(l.args.sessionId, { block });
        }
      }
      from = to + 1n;
      this.next = from;
    }
    // A request that closed below the re-read range can no longer reopen: forget it.
    const settled = head - BigInt(params.indexer.confirmDepth);
    for (const [id, v] of this.closed)
      if (v.block < settled) {
        this.closed.delete(id);
        this.requested.delete(id);
      }
    this.syncedAt = Date.now();
  }

  async miners(): Promise<OnChainMiner[]> {
    await this.sync();
    return (await Promise.all([...this.registered.keys()].map((a) => this.miner(a)))).filter((m) => m !== null);
  }

  async miner(address: Hex): Promise<OnChainMiner | null> {
    const read = { address: this.c.MinerRegistry, abi: abis.MinerRegistry, args: [address] } as const;
    const r = this.client.readContract.bind(this.client);
    const [state, active, frozen, endpoint, tier, capacity, models] = await Promise.all([
      r({ ...read, functionName: "stateOf" }), r({ ...read, functionName: "isActiveMiner" }), r({ ...read, functionName: "isFrozen" }),
      r({ ...read, functionName: "endpointOf" }), r({ ...read, functionName: "tierOf" }), r({ ...read, functionName: "capacityOf" }),
      r({ ...read, functionName: "modelsOf" }),
    ]);
    if (state === MinerState.None) return null;
    return {
      address: address.toLowerCase() as Hex, endpoint, active, frozen, tier: tier === 1 ? "HARD" : "SOFT",
      state: enumName(MinerState, state) as OnChainMiner["state"], capacityGn: capacity[0], load: capacity[1], lastSeen: capacity[2],
      registeredAt: this.registered.get(address.toLowerCase() as Hex)?.at ?? 0, models: models.map((m) => ({ ...m })),
    };
  }

  async openRequests(): Promise<OpenRequest[]> {
    await this.sync();
    const now = BigInt(Math.floor(Date.now() / 1000));
    return [...this.requested.values()].filter((r) => !this.closed.has(r.sessionId) && r.acceptDeadline > now);
  }

  async work(id: Hex): Promise<Work | null> {
    const hit = this.works.get(id);
    if (hit && Date.now() - hit.at < 5000) return hit.value;
    const [ch, se] = await Promise.all([
      this.client.readContract({ address: this.c.ComputeChannel, abi: abis.ComputeChannel, functionName: "channelOf", args: [id] }),
      this.client.readContract({ address: this.c.SessionEscrow, abi: abis.SessionEscrow, functionName: "sessionOf", args: [id] }),
    ]);
    let value: Work | null = null;
    if (ch[6] !== ChannelStatus.None)
      value = { id, kind: "channel", agent: ch[0], signer: ch[1], miner: ch[2], modelHash: ch[3], open: ch[6] === ChannelStatus.Open, nonce: ch[7] };
    else if (se[1] !== SessionStatus.None && se[2] !== ZERO_ADDRESS)
      value = { id, kind: "session", agent: se[0].agent, signer: se[3], miner: se[2], modelHash: se[0].modelHash, open: se[1] === SessionStatus.Accepted, nonce: 0n };
    if (value) {
      this.works.delete(id);
      this.works.set(id, { at: Date.now(), value });
      if (this.works.size > 5000) this.works.delete(this.works.keys().next().value as Hex);
    }
    return value;
  }

  verifyAuth(signer: Hex, auth: RequestAuth, signature: Hex): Promise<boolean> {
    return this.verifyTyped(signer, requestAuthTypedData({ chainId: this.env.chain.id, contract: this.c.SpendVault }, auth), signature);
  }
  /** EOA signatures are checked locally; anything else goes through the chain (ERC-1271). */
  async verifyTyped(signer: Hex, data: TypedDataDefinition, signature: Hex): Promise<boolean> {
    try {
      if ((await recoverTypedDataAddress({ ...data, signature })).toLowerCase() === signer.toLowerCase()) return true;
    } catch {
      // not a 65-byte ECDSA signature
    }
    if (!(await this.client.getCode({ address: signer }))) return false;
    return this.client.verifyTypedData({ ...data, address: signer, signature });
  }
}
