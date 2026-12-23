# How epoch rewards are computed

The reward reserve releases tokens on a fixed schedule. This page describes how the part for miners, verifiers and buyers is divided
each epoch, and what the method cannot do. The code is one pure function, `services/keeper/src/epoch.ts`.

The reserve pays nothing until it is funded, and it never pays more than it holds. The project receives no tokens from the token launch, so the reserve only ever holds what someone
bought or donated and then sent in. Nothing here is a promise of a return.

## Who gets what

| Part | Share of a release | Paid by |
|---|---|---|
| Miners | 75% | epoch root, by capped flops |
| Verifiers | 10% | epoch root, the same for each active seat |
| Buyers (agents) | 10% | epoch root, by what they paid |
| Stakers | 5% | `RewardReserve.release()` directly to the staking pool |

The first three form the epoch budget and are divided 7500 : 1000 : 1000. The contracts know no broker, so the share meant for agents
and brokers goes to the account that paid for the work. All divisions round down. A part that has no recipient, and the rounding
rest, stay in the reserve's epoch budget for later epochs.

## Which work counts

Epoch `n` runs from `startTime + n * 1 day` to one day later. A work counts in the epoch in which its outcome became final: the
latest of its settlement, its challenge deadline and the resolution of its last dispute. While a dispute is open it does not count.
With a challenge window of 7 days, work is rewarded about a week after it settled.

Only events below the indexer's confirmation depth are used, so a short reorg cannot change an epoch that was already computed.

These works are left out, each with its reason in the epoch file:

- a fraud verdict was upheld;
- nothing was paid;
- miner and buyer (or the buyer's signing key) are the same account;
- one of them was the first token or gas funder of the other;
- both have the same first token or gas funder, unless that funder is on the neutral list;
- miner and buyer have only ever traded with each other.

The first token funder is the sender of the first transfer of at least one whole token. Token funders come from the indexed
transfers. Gas funders need a block explorer (`EXPLORER_API_URL`); without one that check does not run, and the epoch file says so
in `method.gasFunderCheck`. The neutral list is in the file too.

The settlement token comes from a launchpad, so most accounts receive their first tokens from the same few contracts: the token's curve, a
router, later the trading pool. **These must be on the neutral list** (`NEUTRAL_FUNDERS`). Otherwise a buyer and a miner who both bought there count as funded by the
same account and are excluded. The protocol's own contracts are always on the list. The indexer must also start at the block in which the token was launched
(`START_BLOCK`), or it takes a later transfer for the first one.

## Flops, capped by payment

Miners are weighted by the flops of their work, but flops are reported by the miner and paid for by a buyer who may be the same
person. So two limits apply to each work:

1. For models with a known parameter count: `flops = min(reported, 2 * parameters * tokens)` (`docs/compute-accounting.md`).
2. `flops <= 2 * rate * paid`, where `rate` is the epoch's median of flops per token paid, weighted by payment.

In words: work that claims more than twice the usual amount of compute for its price is counted at twice the usual amount. Without
payment there is no weight. Buyers are weighted by payment alone.

Example: the median is 1,000 flops per base unit. A work that paid 50 and reports 40,000 counts 40,000. One that paid 50 and reports
900,000 counts 100,000.

## From numbers to claims

1. The keeper writes a file with the budget, the median, every allocation split by role and every exclusion, and serves it at
   `/epochs/<n>`.
2. The Merkle root of the allocations goes on-chain with `postRoot`, signed by the reward signer. The file's address is in the event.
   Without a signer key the file is served as `unsigned` and nothing is posted.
3. For 2 days the root can be cancelled by the owner or the guardian. Then anyone can submit a claim, and the tokens always go to the
   account in the leaf.

The contract checks that a root does not exceed the epoch budget, that each account claims once and that claims do not exceed the
root's total. It does **not** check that the allocation is right.

After an outage, several finished epochs share the budget that is there equally. Epochs more than 14 days old without a root are not
made up for. If a cancelled root comes out the same when it is computed again, it is not posted again: the keeper logs an error and
an operator has to decide.

## Checking an epoch

Anyone can index the chain with the same start block, build the same input and compare the root. The file states its block, budget and
neutral list. Two inputs do not follow from the contracts alone: the neutral list, which the operator chooses, and gas funders, which come
from the explorer. A wrong list shows in the file, but only people can object to it.

## Limits

- **The reward signer is trusted.** One key posts roots. The window to cancel a bad one is the only brake, and it needs someone to look.
- **Trading with yourself is made costly, not impossible.** Funder checks look one step back. Money sent through one more account, or
  through an exchange on the neutral list, passes. Trading with a third account defeats the pair check. What remains is the cost: 15% of each payment
  goes to the audit pool and the network. If the rewards for a payment are worth more than that, self-trading pays. The parameters do not rule
  this out, above all while there is little real activity.
- **The median can be moved.** Who makes more than half of an epoch's payments sets it. Up to twice the median is always accepted,
  so an exaggeration below that is not cut for models without a known parameter count.
- **The cap also hits honest work.** A miner that sells far below the usual price per flop is counted at the cap. Small and large
  models are compared by one median.
- **Honest accounts can be excluded.** A buyer and a miner who only deal with each other get nothing. The same goes for accounts first funded
  by an exchange, pool or faucet that is not on the neutral list, so the operator must keep that list complete.
- **A first funder can be forced on somebody.** Sending a new account one whole token makes the sender its first funder. It costs
  that token, and works only before any other transfer of that size.
- **Flops are an estimate, not a measurement**, and most work is never audited. See `docs/compute-accounting.md` and `docs/proofs.md`.
- **Verifier seats are equal.** A seat is paid for being active at the end of the epoch, not for the number of audits it did.
