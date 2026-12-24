/**
 * Starting parameters. Every value here is a design DEFAULT, not a measured fact.
 * Where a contract holds the value it is bounded on-chain; deploy scripts read params.json,
 * which `pnpm --filter @infer/config build` generates from this file.
 */
const E18 = 10n ** 18n;
const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

export const params = {
  token: { decimals: 18, totalSupply: 1_000_000_000n * E18 },
  miner: {
    minMinerStake: 10_000n * E18,
    capacityBondPerGn: 1n * E18,
    maxOpenExposureBps: 5000,
    unstakeDelay: 0, // no wait of its own: the stake stays until every job is past its challenge window and no dispute is open
    livenessSlashBps: 100,
    maxEndpointBytes: 200,
  },
  verifier: { minVerifierStake: 25_000n * E18, quorumK: 2, minSetSize: 3, unstakeDelay: 10 * DAY },
  session: { confirmWindow: 24 * HOUR, submitGrace: 10 * MIN },
  // A day, so that a miner or chain outage does not cost the miner a whole channel. Cooperative closes never wait.
  channel: { challengePeriod: 24 * HOUR, maxDuration: 30 * DAY },
  split: { minerBps: 8500, auditBps: 100, networkBps: 1400 },
  dispute: {
    challengeWindow: 3 * DAY,
    responseDeadline: 2 * HOUR,
    evidenceDeadline: 2 * HOUR,
    appealWindow: 48 * HOUR,
    challengeBond: 100n * E18,
    challengerBountyBps: 0,
  },
  audit: { rateBps: 250, perVerdictFee: 1n * E18, epochLength: 1 * DAY, commitGrace: 1 * HOUR, revealGrace: 6 * HOUR, anchorBlocks: 20 },
  staking: { stakerUnstakeDelay: 7 * DAY },
  reward: {
    eraLength: 730 * DAY,
    dailyRelease0: 100_000n * E18,
    eraHalvings: 5, // 1, 1/2, 1/4, 1/8, 1/16, then 1/32 forever
    epochLength: 1 * DAY,
    rootChallengeWindow: 2 * DAY,
    splitBps: { miners: 7500, verifiers: 1000, agents: 1000, stakers: 500 },
  },
  units: { maxDuration: 30 * DAY, deliveryGrace: 24 * HOUR },
  governance: { timelockDelay: 48 * HOUR },
  evidence: { retentionAfterWindow: 7 * DAY, maxBytes: 64 * 1024 * 1024 },
  indexer: { confirmDepth: 20 },
  faucet: { amount: 1_000n * E18, cooldown: 24 * HOUR },
} as const;
export type Params = typeof params;

/** Tokens on Robinhood Chain for one coin of our own chain. Fixed in SwapVault. */
export const tokensPerCoin = 10n;

/** Our own chain has a tenth of the units, so every amount is a tenth too and means the same share of the supply. */
const tenth = (v: bigint) => v / tokensPerCoin;
export const ownParams = {
  ...params,
  token: { ...params.token, totalSupply: tenth(params.token.totalSupply) },
  miner: { ...params.miner, minMinerStake: tenth(params.miner.minMinerStake), capacityBondPerGn: tenth(params.miner.capacityBondPerGn) },
  verifier: { ...params.verifier, minVerifierStake: tenth(params.verifier.minVerifierStake) },
  dispute: { ...params.dispute, challengeBond: tenth(params.dispute.challengeBond) },
  audit: { ...params.audit, perVerdictFee: tenth(params.audit.perVerdictFee) },
  reward: { ...params.reward, dailyRelease0: tenth(params.reward.dailyRelease0) },
};
