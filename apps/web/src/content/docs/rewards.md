# Rewards

{{#own}}
Rewards are new coins, created by the chain itself and shared among those who did settled work.
{{/own}}
{{#rh}}
Miners are paid by their customers for now. Daily rewards start later, on {{own}}, where new coins are created.
{{/rh}}

{{#rh}}
> **No daily rewards on Robinhood Chain.** The token has a fixed supply there, so rewards could only come from tokens somebody puts into the reserve. The project does not plan to do that. The reserve is empty, and staking in the pool pays nothing.

Work done now earns {{pct:split.minerBps}} of what the customer pays. It does not count towards later rewards. Miners can also collect [points](/points) for 30 days from 24 December 2026. The [whitepaper](/whitepaper) has the rules.

{{own}} is not running yet and has no date. The rest of this page describes the reserve contract, which is the same in both places.
{{/rh}}
{{#own}}
{{chain}} creates {{tokens:reward.dailyRelease0}} a day in its first two years. The amount then halves every two years, five times, and stays at 1/32 after that. One tenth goes to the validators that make the blocks and to people who stake with them. Nine tenths go to the `RewardReserve` contract, which pays the groups below. No transaction or vote can change the schedule. New software could, if the validators agreed to run it.

These coins exist on {{chain}} only. The supply on Robinhood Chain stays fixed, and no more can go back there than has come in. New coins dilute everyone who holds old ones.
{{/own}}

The [rewards page](/rewards) shows the current balance of the reserve. Anyone can add to it, and nobody can take coins out except through the schedule below.

## The schedule

The reserve may release up to {{tokens:reward.dailyRelease0}} a day in the first era, with the same halvings.{{#own}} In practice it releases what the chain sent it.{{/own}}

If the reserve holds less than the schedule asks for, only what is there is released. The missing part is not owed later.

The governor can change the daily rate through the timelock. One change can at most double it or halve it, and it can never go above 0.1% of the supply at deployment per day.

## Who receives it

| Group | Share | Divided by |
|---|---|---|
| Miners | {{pct:reward.splitBps.miners}} | Recorded compute that was delivered and settled |
| Verifiers | {{pct:reward.splitBps.verifiers}} | Equally among active verifiers |
| Agents and brokers | {{pct:reward.splitBps.agents}} | Settled spend |
| Stakers | {{pct:reward.splitBps.stakers}} | Stake in the staking pool. With no stakers, this part stays in the reserve |

## Claiming

Each day is an epoch. After it ends, the amounts for miners, verifiers and agents are published as a list, and the root of that list goes on-chain. There is then a review period of {{time:reward.rootChallengeWindow}} in which a wrong list can be cancelled, with a public reason. After it, each account claims its amount. Stakers claim from the staking pool instead, at any time.

At launch, one key held by the operator posts the lists. A wrong list can never pay out more than the total posted with it.

## What does not count

Only settled work that passed its checks or was not challenged counts. Work between wallets that look like they belong to the same owner is left out, for example when both were funded from the same address or only ever trade with each other. Every exclusion is listed with its reason.

These rules are simple. They miss careful cheating, and they can exclude honest accounts by mistake.

## Staking

Stakers lock {{ticker}} in the staking pool. The stake is not lent out, not given to miners or verifiers and not slashed. Unstaking takes {{time:staking.stakerUnstakeDelay}}, and the amount stops earning as soon as you ask for it.

We show what was paid, never what might be.
