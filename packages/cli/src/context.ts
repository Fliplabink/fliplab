import path from "node:path";
import { readFile } from "node:fs/promises";
import { InferClient, signerFromAccount, type ChannelSessionOptions, type HttpOptions } from "@infer/sdk";
import { FileChannelStore } from "@infer/sdk/node";
import { createWalletClient, erc20Abi, fallback, http } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { loadEnv, loadNetwork, type Env } from "./env.js";
import { CliError } from "./format.js";
import { isExposed, openKeystore } from "./keystore.js";
import { ChannelLocks } from "./locks.js";

/** Everything a command touches outside itself, so tests can replace it. */
export type Io = {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reads one line without showing it. Null when there is no terminal. */
  askHidden: (question: string) => Promise<string | null>;
  ask: (question: string) => Promise<string | null>;
  http?: HttpOptions;
};
export type KeyFlags = { keystore?: string; passwordFile?: string };

export class Context {
  readonly env: Env;
  constructor(readonly io: Io) { this.env = loadEnv(io.env); }
  get keystorePath(): string { return this.env.INFER_KEYSTORE ?? path.join(this.env.INFER_HOME, "wallet.json"); }

  async password(o: { file?: string | undefined; repeat?: boolean }): Promise<string> {
    if (o.file) return (await readFile(o.file, "utf8")).replace(/\r?\n$/, "");
    if (this.env.INFER_KEYSTORE_PASSWORD) return this.env.INFER_KEYSTORE_PASSWORD;
    const first = await this.io.askHidden("Keystore password: ");
    if (first === null) throw new CliError("No terminal to ask for the password. Set INFER_KEYSTORE_PASSWORD or use --password-file");
    if (o.repeat && (await this.io.askHidden("Repeat password: ")) !== first) throw new CliError("The passwords differ");
    return first;
  }
  async account(f: KeyFlags): Promise<PrivateKeyAccount> {
    const file = f.keystore ?? this.keystorePath;
    if (await isExposed(file).catch(() => false)) this.io.err(`Warning: other users of this machine can read ${file}. Run: chmod 600 ${file}`);
    return openKeystore(file, await this.password({ file: f.passwordFile }));
  }
  /** Client for reads, or for writes when an account is given. */
  client(account?: PrivateKeyAccount): InferClient {
    const { chain, deployment, rpcUrls } = loadNetwork(this.env);
    const urls = rpcUrls.length > 0 ? rpcUrls : chain.rpcUrls.default.http;
    const transport = fallback(urls.map((u) => http(u, { retryCount: 2 })));
    return new InferClient({
      chain, deployment, rpcUrls: urls, ...(this.env.EVIDENCE_URL ? { evidenceUrl: this.env.EVIDENCE_URL } : {}), ...(account ? { walletClient: createWalletClient({ account, chain, transport }) } : {}),
    });
  }
  store(chainId: number): FileChannelStore { return new FileChannelStore(path.join(this.env.INFER_HOME, "channels", String(chainId))); }
  locks(chainId: number): ChannelLocks { return new ChannelLocks(path.join(this.env.INFER_HOME, "channels", String(chainId))); }
  session(client: InferClient, account: PrivateKeyAccount): ChannelSessionOptions {
    return { client, signer: signerFromAccount(account), store: this.store(client.contracts.chain.id), ...(this.io.http ? { http: this.io.http } : {}) };
  }
  /** Unix time by the chain. Expiries are checked there, and the clock of this machine may be wrong. */
  async now(client: InferClient): Promise<number> {
    return Number((await client.contracts.public.getBlock()).timestamp);
  }
  async symbol(client: InferClient): Promise<string> {
    return client.contracts.public.readContract({ address: client.contracts.address("InferenceToken"), abi: erc20Abi, functionName: "symbol" }).catch(() => "tokens");
  }
}
