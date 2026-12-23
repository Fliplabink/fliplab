import { defineChain, type Address, type Chain } from "viem";

/** Mainnet values re-read from the live RPC. */
export const robinhoodChain: Chain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

/** Deploy scripts re-check the chain id before use. */
export const robinhoodTestnet: Chain = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Explorer", url: "https://explorer.testnet.chain.robinhood.com" } },
  testnet: true,
});

export const localDemo: Chain = defineChain({
  id: 31337,
  name: "Local demo chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  testnet: true,
});

const ownCoin = { name: "Fliplab", symbol: "FLIP", decimals: 18 };
/** Our own chain. The numbers are the same as in chain/app/config/chain.go. */
export const ownChain: Chain = defineChain({
  id: 35470,
  name: "Fliplab Chain",
  nativeCurrency: ownCoin,
  rpcUrls: { default: { http: ["https://rpc.fliplab.ink"] } },
});
export const ownTestnet: Chain = defineChain({
  id: 35471,
  name: "Fliplab Testnet",
  nativeCurrency: ownCoin,
  rpcUrls: { default: { http: ["https://testnet-production-4091e8b7.up.railway.app/rpc"] } },
  testnet: true,
});
/** Four validators on this computer: pnpm demo --l1 */
export const ownLocal: Chain = defineChain({
  id: 35472,
  name: "Fliplab Local",
  nativeCurrency: ownCoin,
  rpcUrls: { default: { http: ["http://127.0.0.1:27002"] } },
  testnet: true,
});

/** On our own chain the coin is also an ERC-20 at this address. Its balances are the coin balances. */
export const nativeToken: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const isNativeToken = (a: string) => a.toLowerCase() === nativeToken.toLowerCase();
/** Chains whose coins are worth something. Demo code refuses to run on them. */
export const mainnetIds: readonly number[] = [4663, 35470];
/** Our own chain: main, test and local network. */
export const ownIds: readonly number[] = [35470, 35471, 35472];
/** Chains that exist on one computer only. */
export const localIds: readonly number[] = [31337, 35472];

export const chains: readonly [Chain, ...Chain[]] = [robinhoodChain, robinhoodTestnet, localDemo, ownChain, ownTestnet, ownLocal];
export function getChain(id: number): Chain {
  const c = chains.find((x) => x.id === id);
  if (!c) throw new Error(`Unsupported chain id ${id}`);
  return c;
}

export type TokenInfo = { address: Address; symbol: string; decimals: number };
export const mainnetTokens = {
  USDG: { address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", symbol: "USDG", decimals: 6 },
  cbBTC: { address: "0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4", symbol: "cbBTC", decimals: 8 },
} as const satisfies Record<string, TokenInfo>;

export const priceFeeds = {
  4663: {
    ethUsd: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9",
    usdgUsd: "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2",
  },
} as const;

/** Never accept, list or route through these. */
export const denyList: readonly { address: Address; reason: string }[] = [
  { address: "0x6a45E05B82FE3cA90e92a8b6801E27d38F41D101", reason: "Impostor token: 18-decimal contract using the WBTC symbol" },
  { address: "0xd3FCec4E6C6bF5D7369A912Dd52AB810F9b266d1", reason: "Empty bridge-derived cbBTC, confusable with the live one" },
];
export const isDenied = (a: string) => denyList.some((d) => d.address.toLowerCase() === a.toLowerCase());
