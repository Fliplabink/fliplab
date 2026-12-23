import type { ChannelStateJson, Hex } from "@infer/protocol";

/** Everything needed to continue or close a channel after a restart. Prompts and answers are never stored. */
export type ChannelRecord = {
  version: 1;
  chainId: number;
  channelId: Hex;
  agent: Hex;
  signer: Hex;
  miner: Hex;
  modelHash: Hex;
  modelId: string;
  /** Base URL that serves /channels/:id/turns: the miner itself or a gateway. */
  endpoint: string;
  priceInPerM: string;
  priceOutPerM: string;
  deposit: string;
  expiry: number;
  /** True when the money came from the SpendVault. */
  viaVault: boolean;
  /** Transcript leaves and fingerprint hashes of every accepted turn. */
  leaves: Hex[];
  fingerprintHashes: Hex[];
  inputTokens: number;
  outputTokens: number;
  state: ChannelStateJson;
  stateSignature: Hex | null;
  authNonce: string;
  closed: boolean;
  openedAt: number;
};
export interface ChannelStore {
  get(channelId: Hex): Promise<ChannelRecord | null>;
  put(record: ChannelRecord): Promise<void>;
  list(): Promise<ChannelRecord[]>;
}
export class MemoryChannelStore implements ChannelStore {
  private readonly map = new Map<string, string>();
  async get(id: Hex): Promise<ChannelRecord | null> {
    const v = this.map.get(id.toLowerCase());
    return v ? (JSON.parse(v) as ChannelRecord) : null;
  }
  async put(r: ChannelRecord): Promise<void> {
    this.map.set(r.channelId.toLowerCase(), JSON.stringify(r));
  }
  async list(): Promise<ChannelRecord[]> {
    return [...this.map.values()].map((v) => JSON.parse(v) as ChannelRecord);
  }
}
/** For browsers: any object with the Web Storage methods. */
export class WebStorageChannelStore implements ChannelStore {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem" | "key" | "length">, private readonly prefix = "infer.channel.") {}
  async get(id: Hex): Promise<ChannelRecord | null> {
    const v = this.storage.getItem(this.prefix + id.toLowerCase());
    return v ? (JSON.parse(v) as ChannelRecord) : null;
  }
  async put(r: ChannelRecord): Promise<void> {
    this.storage.setItem(this.prefix + r.channelId.toLowerCase(), JSON.stringify(r));
  }
  async list(): Promise<ChannelRecord[]> {
    const out: ChannelRecord[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const k = this.storage.key(i);
      if (k?.startsWith(this.prefix)) out.push(JSON.parse(this.storage.getItem(k)!) as ChannelRecord);
    }
    return out;
  }
}
