import { abis, accountAbis } from "@infer/protocol";
import { parseDeployment, type ContractName, type Deployment } from "@infer/config";
import type { Address } from "viem";

const raw = process.env.NEXT_PUBLIC_DEPLOYMENT ?? "";
const deployment: Deployment | null = raw ? parseDeployment(raw) : null;

/** deployments/<chainId>.json as it was at build time, or null when nothing is deployed on this chain. */
export function getDeployment(): Deployment | null {
  return deployment;
}

type Abis = typeof abis;
export type Contracts = { [K in ContractName]: { address: Address; abi: Abis[K] } };
const contracts: Contracts | null = deployment
  ? (Object.fromEntries(Object.entries(deployment.contracts).filter(([n]) => n in abis).map(([n, address]) => [n, { address, abi: abis[n as ContractName] }])) as unknown as Contracts)
  : null;

/** Address and typed ABI per contract, ready to spread into wagmi hooks. Null when not deployed on this network. */
export function useContracts(): Contracts | null {
  return contracts;
}
export const getContracts = () => contracts;
/** Makes the accounts that hold a miner's stake for its owner. Null where it is not deployed. */
export const minerAccounts = deployment?.contracts.MinerAccounts ? { address: deployment.contracts.MinerAccounts, abi: accountAbis.MinerAccounts } : null;
export const minerAccountAbi = accountAbis.MinerAccount;
export { abis };
