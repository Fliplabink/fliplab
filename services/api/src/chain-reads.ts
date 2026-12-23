import type { Deployment } from "@infer/config";
import { contractAbis, readMany, type Call, type ChainClient } from "@infer/indexer";
import type { StakeView, Hex } from "@infer/protocol";

export type RewardsLive = { reserveBalance: bigint; epochBudget: bigint; totalReleased: bigint; currentEra: number; currentDailyRelease: bigint; currentEpoch: number };
export type MinerLive = { stake: bigint; lockedExposure: bigint; activeWork: number };
/** Values that only the chain knows. An interface, so tests can stand in for a node. */
export interface ChainReads {
  head(): Promise<number>;
  miner(address: Hex): Promise<MinerLive>;
  stake(address: Hex): Promise<StakeView>;
  rewards(): Promise<RewardsLive>;
}

const TTL_MS = 3000;
const MAX_ENTRIES = 2000;
/** Short-lived cache that also merges identical requests in flight, so public traffic cannot multiply RPC calls. */
export function cached<A extends unknown[], R>(fn: (...a: A) => Promise<R>, ttl = TTL_MS): (...a: A) => Promise<R> {
  const map = new Map<string, { at: number; value: Promise<R> }>();
  return (...a) => {
    const key = a.join("|");
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = fn(...a);
    map.delete(key);
    map.set(key, { at: Date.now(), value });
    if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
    value.catch(() => { if (map.get(key)?.value === value) map.delete(key); });
    return value;
  };
}

export function createChainReads(client: ChainClient, d: Deployment): ChainReads {
  const call = (contract: keyof Deployment["contracts"], functionName: string, ...args: unknown[]): Call =>
    ({ address: d.contracts[contract], abi: contractAbis[contract], functionName, args });
  return {
    head: cached(async () => Number(await client.getBlockNumber())),
    miner: cached(async (a: Hex) => {
      const [stake, locked, active] = (await readMany(client, [
        call("MinerRegistry", "stakeOf", a), call("MinerRegistry", "lockedExposureOf", a), call("MinerRegistry", "activeWorkOf", a),
      ])) as [bigint, bigint, bigint];
      return { stake, lockedExposure: locked, activeWork: Number(active) };
    }),
    stake: cached(async (a: Hex) => {
      const [staked, pending, earned] = (await readMany(client, [
        call("StakingPool", "stakedOf", a), call("StakingPool", "pendingUnstakeOf", a), call("StakingPool", "earned", a),
      ])) as [bigint, readonly [bigint, bigint], bigint];
      return {
        address: a, staked: staked.toString(), pendingUnstake: pending[0].toString(),
        withdrawableAt: pending[0] > 0n ? Number(pending[1]) : null, earned: earned.toString(),
      };
    }),
    rewards: cached(async () => {
      const [balance, budget, released, era, daily, epoch] = (await readMany(client, [
        "reserveBalance", "epochBudget", "totalReleased", "currentEra", "currentDailyRelease", "currentEpoch",
      ].map((f) => call("RewardReserve", f)))) as bigint[];
      return {
        reserveBalance: balance!, epochBudget: budget!, totalReleased: released!, currentEra: Number(era), currentDailyRelease: daily!, currentEpoch: Number(epoch),
      };
    }),
  };
}
