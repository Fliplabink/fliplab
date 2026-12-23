import { abis } from "@infer/protocol";
import type { ContractName, Deployment } from "@infer/config";
import {
  createPublicClient, erc20Abi, fallback, http, parseEventLogs, type Account, type Address, type Chain, type ContractFunctionArgs, type ContractFunctionName,
  type ContractFunctionReturnType, type Hex, type PublicClient, type TransactionReceipt, type WalletClient,
} from "viem";
import { InferError } from "./errors.js";

export type Abis = typeof abis;
type Read<N extends ContractName> = ContractFunctionName<Abis[N], "view" | "pure">;
type Write<N extends ContractName> = ContractFunctionName<Abis[N], "nonpayable" | "payable">;
export type TxResult = { hash: Hex; receipt: TransactionReceipt };

export type ContractsOptions = {
  chain: Chain;
  deployment: Deployment;
  /** One or more RPC endpoints, tried in order. Defaults to the chain's public one. */
  rpcUrls?: readonly string[];
  publicClient?: PublicClient;
  walletClient?: WalletClient;
  /** Confirmations to wait for after each write. */
  confirmations?: number;
};

/** Thin typed layer over viem: every write is simulated first and only returns once it is mined successfully. */
export class Contracts {
  readonly chain: Chain;
  readonly deployment: Deployment;
  readonly public: PublicClient;
  readonly wallet: WalletClient | undefined;
  private readonly confirmations: number;

  constructor(o: ContractsOptions) {
    if (o.deployment.chainId !== o.chain.id) throw new InferError("wrong_chain", `The deployment is for chain ${o.deployment.chainId}, not ${o.chain.id}`);
    this.chain = o.chain;
    this.deployment = o.deployment;
    const urls = o.rpcUrls?.length ? o.rpcUrls : o.chain.rpcUrls.default.http;
    this.public = o.publicClient ?? (createPublicClient({ chain: o.chain, transport: fallback(urls.map((u) => http(u, { retryCount: 2 }))) }) as PublicClient);
    this.wallet = o.walletClient;
    this.confirmations = o.confirmations ?? 1;
  }
  address(name: ContractName): Address {
    return this.deployment.contracts[name];
  }
  ctx(name: ContractName): { chainId: number; contract: Address } {
    return { chainId: this.chain.id, contract: this.address(name) };
  }
  account(): Account {
    const a = this.wallet?.account;
    if (!a) throw new InferError("no_wallet", "Connect a wallet or load a key first");
    return a;
  }
  read<const N extends ContractName, const F extends Read<N>>(
    name: N, functionName: F, args: ContractFunctionArgs<Abis[N], "view" | "pure", F>,
  ): Promise<ContractFunctionReturnType<Abis[N], "view" | "pure", F>> {
    return this.public.readContract({ address: this.address(name), abi: abis[name], functionName, args } as never) as never;
  }
  async write<const N extends ContractName, const F extends Write<N>>(
    name: N, functionName: F, args: ContractFunctionArgs<Abis[N], "nonpayable" | "payable", F>,
  ): Promise<TxResult> {
    return this.send({ address: this.address(name), abi: abis[name], functionName, args });
  }
  private async send(call: { address: Address; abi: unknown; functionName: string; args: unknown }): Promise<TxResult> {
    const account = this.account();
    const wallet = this.wallet!;
    const onChain = await wallet.getChainId();
    if (onChain !== this.chain.id) throw new InferError("wrong_chain", `The wallet is on chain ${onChain}. Switch to ${this.chain.name} (${this.chain.id}).`);
    const { request } = await this.public.simulateContract({ ...call, account, chain: this.chain } as never);
    const hash = await wallet.writeContract(request as never);
    const receipt = await this.public.waitForTransactionReceipt({ hash, confirmations: this.confirmations });
    if (receipt.status !== "success") throw new InferError("reverted", `Transaction ${hash} was mined but failed. Nothing changed except the gas spent.`);
    return { hash, receipt };
  }
  /** Args of the first matching event of `name` in a receipt. */
  event<const N extends ContractName>(name: N, eventName: string, receipt: TransactionReceipt): Record<string, unknown> {
    const own = receipt.logs.filter((l) => l.address.toLowerCase() === this.address(name).toLowerCase());
    const found = parseEventLogs({ abi: abis[name] as never, eventName: eventName as never, logs: own })[0] as { args?: unknown } | undefined;
    if (!found?.args) throw new InferError("missing_event", `The transaction did not emit ${eventName}`);
    return found.args as Record<string, unknown>;
  }
  /** Approves exactly `amount` when the current allowance is lower. Returns the approval, or null when none was needed. */
  async approve(token: Address, spender: Address, amount: bigint): Promise<TxResult | null> {
    const owner = this.account().address;
    const have = await this.public.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
    if (have >= amount) return null;
    return this.send({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  }
  approveToken(spender: ContractName, amount: bigint): Promise<TxResult | null> {
    return this.approve(this.address("InferenceToken"), this.address(spender), amount);
  }
  tokenBalance(owner: Address, token: Address = this.address("InferenceToken")): Promise<bigint> {
    return this.public.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  }
  transferToken(to: Address, amount: bigint): Promise<TxResult> {
    return this.send({ address: this.address("InferenceToken"), abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  }
}
