import { createConfig, createStorage, fallback, http, injected } from "wagmi";
import { chain, rpcUrls, tokenChain } from "./chain";
import { createOptionalConnector as demoWallet } from "./connectors/demo-wallet";
import { createOptionalConnector as walletConnect } from "./connectors/wallet-connect";
import { env } from "./env";

const transports = rpcUrls.map((u) => http(u, { batch: true, retryCount: 2 }));
export const wagmiConfig = createConfig({
  chains: tokenChain.id === chain.id ? [chain] : [chain, tokenChain],
  connectors: [demoWallet(), injected(), walletConnect()].filter((c) => c !== null),
  transports: { [tokenChain.id]: http(env.tokenRpc || undefined, { batch: true, retryCount: 2 }), [chain.id]: transports.length > 1 ? fallback(transports) : transports[0]! },
  ssr: true,
  ...(typeof window === "undefined" ? {} : { storage: createStorage({ storage: window.localStorage, key: "infer.wallet" }) }),
});
