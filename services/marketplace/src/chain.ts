import type { Deployment } from "@infer/config";
import { contractAbis, type ChainClient } from "@infer/indexer";
import { marketMessageTypedData, type Hex, type MarketMessage } from "@infer/protocol";
import { recoverTypedDataAddress } from "viem";

export type Deal = { sender: Hex; recipient: Hex; token: Hex; amount: bigint; hashlock: Hex; timeout: number; state: "locked" | "claimed" | "refunded" };
export type PaidWork = { payer: Hex; miner: Hex; amount: bigint; active: boolean };
/** Everything the marketplace asks the chain. It only reads: this service holds no key. */
export interface MarketChain {
  context: { chainId: number; contract: Hex };
  paymentToken: Hex;
  now(): Promise<number>;
  tokenAllowed(token: Hex): Promise<boolean>;
  deal(id: Hex): Promise<Deal | null>;
  session(id: Hex): Promise<PaidWork | null>;
  channel(id: Hex): Promise<PaidWork | null>;
  /** Contract wallets (ERC-1271). Plain keys are recovered without a call. */
  verifyContractSignature(m: MarketMessage, signature: Hex): Promise<boolean>;
}

const low = (a: string) => a.toLowerCase() as Hex;
const isZero = (a: string) => /^0x0+$/.test(a);

export function createMarketChain(client: ChainClient, d: Deployment): MarketChain {
  const read = <T>(contract: "HashlockEscrow" | "SessionEscrow" | "ComputeChannel", functionName: string, args: readonly unknown[]) =>
    client.readContract({ address: d.contracts[contract], abi: contractAbis[contract], functionName, args }) as Promise<T>;
  const context = { chainId: d.chainId, contract: low(d.contracts.HashlockEscrow) };
  return {
    context, paymentToken: low(d.contracts.InferenceToken),
    now: async () => Number((await client.getBlock()).timestamp),
    tokenAllowed: (token) => read<boolean>("HashlockEscrow", "isAllowed", [token]),
    deal: async (id) => {
      const [sender, recipient, token, amount, hashlock, timeout, state] = await read<[Hex, Hex, Hex, bigint, Hex, bigint, number]>("HashlockEscrow", "lockOf", [id]);
      const name = ([null, "locked", "claimed", "refunded"] as const)[state];
      return name ? { sender: low(sender), recipient: low(recipient), token: low(token), amount, hashlock: low(hashlock), timeout: Number(timeout), state: name } : null;
    },
    session: async (id) => {
      const [req, status, miner] = await read<[{ agent: Hex; fee: bigint }, number, Hex]>("SessionEscrow", "sessionOf", [id]);
      // None, Requested, Accepted, Submitted, Settled, then the refunded states.
      return isZero(req.agent) ? null : { payer: low(req.agent), miner: low(miner), amount: req.fee, active: status >= 2 && status <= 4 };
    },
    channel: async (id) => {
      const [agent, , miner, , deposit, , status, , paid] = await read<[Hex, Hex, Hex, Hex, bigint, bigint, number, bigint, bigint]>("ComputeChannel", "channelOf", [id]);
      // None, Open, Closing, Settled, then refunded. A settled channel counts for what it paid, not for its deposit.
      return isZero(agent) ? null : { payer: low(agent), miner: low(miner), amount: status === 3 ? paid : deposit, active: status >= 1 && status <= 3 };
    },
    verifyContractSignature: (m, signature) => client.verifyTypedData({ ...marketMessageTypedData(context, m), address: m.author, signature } as never),
  };
}

export async function signedBy(chain: MarketChain, m: MarketMessage, signature: Hex): Promise<boolean> {
  const recovered = await recoverTypedDataAddress({ ...marketMessageTypedData(chain.context, m), signature } as never).catch(() => null);
  return recovered?.toLowerCase() === m.author || chain.verifyContractSignature(m, signature);
}
