import { createConnector, type CreateConnectorFn } from "wagmi";
import { createPublicClient, createWalletClient, hexToBigInt, http, numberToHex, parseEther, type Address, type Chain, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chain, isLocalChain, rpcUrls, tokenChain } from "../chain";
import { env } from "../env";

const KEY = "infer.demo-wallet.key";
const ON = "infer.demo-wallet.connected";

/** Throwaway key for the local demo chain only. It is made in this browser and stays in its localStorage. */
function account() {
  let key = localStorage.getItem(KEY) as Hex | null;
  if (!key || !/^0x[0-9a-f]{64}$/.test(key)) {
    key = generatePrivateKey();
    localStorage.setItem(KEY, key);
  }
  return privateKeyToAccount(key);
}

type TxParams = { to?: Address; data?: Hex; value?: Hex; gas?: Hex };

/**
 * Gives an address ETH for network costs on the local demo chain, through the local node's own balance setting.
 * Returns false when the node does not offer that. No other chain has this call.
 */
export async function topUpLocalEth(address: string): Promise<boolean> {
  // On our own chain the faucet sends the coin itself. The stand-in for the token's chain still has this call.
  const at = chain.id === 31337 ? { chain, transport: http(rpcUrls[0]) } : tokenChain.id === 31337 ? { chain: tokenChain, transport: http(env.tokenRpc) } : null;
  if (!at) return false;
  const rpc = createPublicClient(at);
  try {
    if ((await rpc.getBalance({ address: address as Address })) >= parseEther("1")) return true;
    await rpc.request({ method: "anvil_setBalance", params: [address, numberToHex(parseEther("10"))] } as never);
    return true;
  } catch {
    return false;
  }
}

/** Local-demo wallet, so the whole flow works without a browser extension. */
export function createOptionalConnector(): CreateConnectorFn | null {
  if (!isLocalChain) return null;
  return createConnector((config) => {
    let current: Chain = chain;
    const client = () => createWalletClient({ account: account(), chain: current, transport: http(current.id === chain.id ? rpcUrls[0] : env.tokenRpc) });
    async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
      const p = (params ?? []) as unknown[];
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [account().address];
        case "eth_chainId":
          return numberToHex(current.id);
        case "eth_sendTransaction": {
          const tx = p[0] as TxParams;
          return client().sendTransaction({
            to: tx.to ?? null,
            ...(tx.data ? { data: tx.data } : {}),
            ...(tx.value ? { value: hexToBigInt(tx.value) } : {}),
            ...(tx.gas ? { gas: hexToBigInt(tx.gas) } : {}),
          });
        }
        case "personal_sign":
          return account().signMessage({ message: { raw: p[0] as Hex } });
        case "eth_signTypedData_v4": {
          const { domain, types, primaryType, message } = JSON.parse(p[1] as string);
          const { EIP712Domain: _drop, ...rest } = types;
          return account().signTypedData({ domain, types: rest, primaryType, message });
        }
        case "wallet_switchEthereumChain":
          current = [chain, tokenChain].find((x) => x.id === Number((p[0] as { chainId: Hex }).chainId)) ?? current;
          config.emitter.emit("change", { chainId: current.id });
          return null;
        default:
          return client().request({ method, params: p } as never);
      }
    }
    const provider = { request };
    return {
      id: "demoWallet",
      name: "Demo wallet",
      type: "demoWallet",
      async connect() {
        localStorage.setItem(ON, "1");
        await topUpLocalEth(account().address);
        return { accounts: [account().address], chainId: current.id } as never;
      },
      async disconnect() {
        localStorage.removeItem(ON);
      },
      async getAccounts() {
        return [account().address];
      },
      async getChainId() {
        return current.id;
      },
      async switchChain({ chainId }) {
        await request({ method: "wallet_switchEthereumChain", params: [{ chainId: numberToHex(chainId) }] });
        return current;
      },
      async getProvider() {
        return provider;
      },
      async isAuthorized() {
        return localStorage.getItem(ON) === "1";
      },
      onAccountsChanged() {},
      onChainChanged() {},
      onDisconnect() {
        config.emitter.emit("disconnect");
      },
    };
  });
}
