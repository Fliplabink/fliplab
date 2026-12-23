import { createPublicClient, createWalletClient, http, parseEther, parseEventLogs, type Abi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { expect, test } from "@playwright/test";
import { getChain } from "@infer/config";
import { abis } from "@infer/protocol";
import { demo } from "./env";

const chain = getChain(demo.deployment.chainId);
/** Our own chain with real validators. Its clock cannot be moved, and its coin is the token. */
export const ownChain = chain.id !== 31337;
export const E18 = 10n ** 18n;
const transport = http(demo.rpcUrl);
export const pub = createPublicClient({ chain, transport, pollingInterval: 200 });
export const rpc = (method: string, params: unknown[] = []) => pub.request({ method, params } as never) as Promise<unknown>;

type Name = keyof typeof abis;
export const at = (name: string) => demo.deployment.contracts[name] as Address;
export async function send(account: PrivateKeyAccount, name: Name, functionName: string, args: readonly unknown[] = []) {
  const wallet = createWalletClient({ account, chain, transport });
  const call = { address: at(name), abi: abis[name] as unknown as Abi, functionName, args };
  await pub.simulateContract({ ...call, account } as never); // a clear revert reason beats a failed receipt
  const hash = await wallet.writeContract(call as never);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${name}.${functionName} reverted`);
  return receipt;
}
export const read = <T>(name: Name, functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: at(name), abi: abis[name] as unknown as Abi, functionName, args }) as Promise<T>;
export const balance = (a: Address) => read<bigint>("InferenceToken", "balanceOf", [a]);
/** Checks a balance to the last unit. On our own chain network costs come out of the same coin, so there it is the coin that `newWallet` adds, less those costs. */
export async function expectBalance(a: Address, amount: bigint) {
  const has = await balance(a);
  if (!ownChain) return expect(has).toBe(amount);
  expect(has).toBeLessThanOrEqual(amount + E18);
  expect(has).toBeGreaterThan(amount + E18 - E18 / 20n);
}
export const eventArg = <T>(receipt: { logs: unknown[] }, name: Name, eventName: string, arg: string): T => {
  const [log] = parseEventLogs({ abi: abis[name] as unknown as Abi, logs: receipt.logs as never, eventName }) as unknown as { args: Record<string, unknown> }[];
  if (!log) throw new Error(`${eventName} was not emitted`);
  return log.args[arg] as T;
};

export type Wallet = { key: Hex; address: Address; account: PrivateKeyAccount };
/** A new wallet with ETH and `tokens` whole tokens plus `extra` base units. Tests never share buyers, so they cannot disturb each other. */
export async function newWallet(tokens = 1_000n, extra = 0n): Promise<Wallet> {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  if (!ownChain) await rpc("anvil_setBalance", [account.address, `0x${parseEther("10").toString(16)}`]);
  // A coin more on our own chain, for network costs.
  if (ownChain) extra += E18;
  if (tokens + extra > 0n) await send(privateKeyToAccount(demo.funder.privateKey), "InferenceToken", "transfer", [account.address, tokens * E18 + extra]);
  return { key, address: account.address, account };
}
/** Gives a wallet that a program made what it needs for network costs. */
export async function fundCosts(a: Address) {
  if (ownChain) await send(privateKeyToAccount(demo.funder.privateKey), "InferenceToken", "transfer", [a, E18]);
  else await rpc("anvil_setBalance", [a, `0x${parseEther("10").toString(16)}`]);
}
/** Moves the chain's clock forward and mines a block with the new time. */
export async function advance(seconds: number) {
  test.skip(ownChain, "needs a chain whose clock can be moved");
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine");
}
/** Anyone may send a transaction that is due, and the keeper does so within seconds. Without gas it leaves them to the buttons under test. */
export async function keeperGas(on: boolean) {
  if (demo.keeper && !ownChain) await rpc("anvil_setBalance", [demo.keeper, on ? `0x${parseEther("1000").toString(16)}` : "0x0"]);
}
export const chainTime = async () => Number((await pub.getBlock()).timestamp);

/** A miner that is registered and staked but whose endpoint never answers. */
export async function deadMiner(modelId = "e2e-silent", modelHash: Hex = `0x${"5e".repeat(32)}`): Promise<Wallet & { modelHash: Hex; modelId: string }> {
  const stake = await read<bigint>("MinerRegistry", "requiredStake", [0n]);
  const m = await newWallet(1_000n, stake);
  await send(m.account, "InferenceToken", "approve", [at("MinerRegistry"), stake]);
  await send(m.account, "MinerRegistry", "register", ["http://127.0.0.1:9", [{ modelHash, modelId, priceInPerM: E18, priceOutPerM: 2n * E18 }], 0, 0n, stake]);
  return { ...m, modelHash, modelId };
}
