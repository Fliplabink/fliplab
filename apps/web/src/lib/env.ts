/** Public settings, validated and filled in by next.config.ts at build time. Each one is inlined by the compiler. */
export const env = {
  chainId: Number(process.env.NEXT_PUBLIC_CHAIN_ID),
  /** Set once the token is launched and before the other contracts are deployed. */
  tokenAddress: process.env.NEXT_PUBLIC_TOKEN_ADDRESS ?? "",
  vaultAddress: process.env.NEXT_PUBLIC_VAULT_ADDRESS ?? "",
  tokenRpc: process.env.NEXT_PUBLIC_TOKEN_RPC ?? "",
  stage: process.env.NEXT_PUBLIC_STAGE ?? "",
  rpcPrimary: process.env.NEXT_PUBLIC_RPC_PRIMARY ?? "",
  rpcSecondary: process.env.NEXT_PUBLIC_RPC_SECONDARY ?? "",
  apiUrl: (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, ""),
  gatewayUrl: (process.env.NEXT_PUBLIC_GATEWAY_URL ?? "").replace(/\/+$/, ""),
  marketplaceUrl: (process.env.NEXT_PUBLIC_MARKETPLACE_URL ?? "").replace(/\/+$/, ""),
  faucetUrl: (process.env.NEXT_PUBLIC_FAUCET_URL ?? "").replace(/\/+$/, ""),
  walletConnectProjectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "",
  points: process.env.NEXT_PUBLIC_POINTS === "1",
  demo: process.env.NEXT_PUBLIC_DEMO === "1",
} as const;
