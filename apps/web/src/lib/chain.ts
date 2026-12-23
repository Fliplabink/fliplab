import { getChain, localIds, ownChain, ownIds, ownLocal, ownTestnet, robinhoodChain, robinhoodTestnet } from "@infer/config";
import type { Address, Chain } from "viem";
import { getDeployment } from "./deployment";
import { env } from "./env";

/** The chain the marketplace runs on. */
export const chain: Chain = getChain(env.chainId);
/** The coin that pays network costs there. */
export const coin = chain.nativeCurrency.symbol;
/** On our own chain the coin and the token are the same thing. */
export const isOwnChain = ownIds.includes(chain.id);
const bridge = getDeployment()?.bridge;
/** Our own chain, also while the marketplace still runs on Robinhood Chain. */
export const homeChain: Chain = isOwnChain ? chain : chain.id === robinhoodChain.id ? ownChain : chain.id === robinhoodTestnet.id ? ownTestnet : ownLocal;
/** False while our own chain has no first block yet. */
export const started = !isOwnChain || getDeployment() !== null;
/** Where the token is traded and locked. The marketplace's own chain, unless that is ours. */
export const tokenChain: Chain = bridge ? getChain(bridge.chainId) : chain.id === ownChain.id ? robinhoodChain : chain.id === ownTestnet.id ? robinhoodTestnet : chain;
/** The end of the bridge on the token's chain. Known before our chain starts, because locks are collected there first. */
export const vaultAddress: Address | null = bridge?.vault ?? ((env.vaultAddress || null) as Address | null);
export const gateAddress: Address | null = bridge?.gate ?? null;
export const chainId = chain.id;
export const isLocalChain = localIds.includes(chain.id);
export const isTestnet = chain.testnet === true;
/** Null on chains without a block explorer. */
const explorerOf = (on: Chain): string | null => on.blockExplorers?.default.url ?? null;
export const txUrl = (hash: string, on: Chain = chain) => (explorerOf(on) ? `${explorerOf(on)}/tx/${hash}` : null);
export const addressUrl = (address: string, on: Chain = chain) => (explorerOf(on) ? `${explorerOf(on)}/address/${address}` : null);
export const rpcUrls = [env.rpcPrimary, env.rpcSecondary].filter(Boolean);
