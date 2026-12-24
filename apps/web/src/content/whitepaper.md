# {{own}}: a network for AI compute that can be checked

Version 1.9, 24 December 2026

> The network described here has not started, and nobody outside the project has audited its software.

## Summary

{{name}} is a market where people and software agents pay GPU owners to run open-weight AI models. Each job leaves records that others can check, and a miner that is proven to have cheated loses its whole stake.

The market is open on Robinhood Chain, where the token {{ticker}} trades. This paper describes the second step: {{own}}, a blockchain of our own. Four things change there.

| | On Robinhood Chain | On {{own}} |
|---|---|---|
| Units | 1,000,000,000 tokens | 100,000,000 coins at the start. Ten tokens become one coin |
| What miners receive | 85% of what customers pay | 85% of what customers pay, and a part of the new coins created each day |
| Network costs | Paid in ETH | Paid in {{ticker}} |
| Who makes the blocks | Robinhood Chain | Validators that stake {{ticker}} |

## 1. The problem

Someone who rents a model over the internet cannot see which model answered. A provider can run a smaller or more heavily compressed model than it sells and keep the difference. The buyer sees only text, and text alone does not show it.

Running every job twice would settle the question and double the cost. {{name}} takes a middle way: records for every job, checks for a sample, and a stake that is lost when a check proves fraud.

## 2. How a job works

1. **Order.** The buyer names a model by the hash of its weights and locks a payment in a contract. For longer work, the buyer opens a channel with one deposit and signs a new total after each answer.
2. **Run.** The miner runs the model. For every 32 tokens it stores a small fingerprint of the model's internal state.
3. **Record.** Both sides sign the transcript. Its hash, a commitment to the fingerprints and the hash of the evidence go on the chain.
4. **Settle.** The payment is split: 85% to the miner, 14% to verifiers, 1% to the audit pool. While no verifier is active, the audit pool gets the verifiers' part. The miner's part is held for 3 days.
5. **Check.** About one job in forty is drawn, with larger ones more likely. A checker runs part of it again on the same weights and compares fingerprints.
6. **Dispute.** Anyone can challenge a job within these 3 days. After that a job is final, also if a mistake or cheating is found later. A miner that is proven to have cheated, or that does not answer, loses 100% of its stake and is banned. The buyer is refunded.

### When a miner leaves

A miner can leave at any time and gets no new work from then on. Its stake comes back at once if there is no paid job from the last 3 days, no unfinished work and no open dispute. Otherwise it comes back as soon as that is over. An open payment channel counts as unfinished work. The miner program closes the used ones and gives the unused ones back as soon as the miner leaves. Closing takes a day, then the 3 days begin. Pay for a job is always held for 3 days.

The short time has a price: buyers and checkers have 3 days to find a wrong answer. Before version 1.9 it was 7 days for a dispute and 10 days for the stake.

### Two keys for a miner

On Robinhood Chain a miner can stake from its main wallet and let a separate mining key do the work. The private key of the main wallet never touches the computer that mines. The stake sits in a small contract, made by `0xe4aFC4473d02AD1a47b920dB57DD474f94683bd0`, that pays out to the main wallet only. The mining key can take work, deliver it and answer disputes. It cannot take the stake or the earnings, and the owner can replace it at any time. A thief with the mining key can still do false work, and that costs the stake.

### What the check can and cannot tell

We measured two public models, Qwen2.5-0.5B-Instruct and Qwen2.5-1.5B-Instruct. One graphics card made 24 answers with each, and a processor checked them. All honest answers passed. A sibling model and the same model cut to 4 bits were always told apart. The same model cut to 8 bits almost never was. Other models and other cards have not been measured. Audits of a model without a measurement end without a result.

The check shows which model ran. It does not show that an answer is true. A single dishonest answer can also slip past a sample.

## 3. Why a chain of our own

- **New coins for work.** The token on Robinhood Chain has a fixed supply and nobody can create more. Daily rewards need a network that creates its own coin.
- **One coin for everything.** Users pay for compute and for network costs with the same coin.
- **Known rules.** The reward schedule is part of the network's software. No transaction and no vote can change it. Only new software could, if the validators agreed to run it.

It also has a price. A young network with few validators is easier to attack than an established one. Section 8 says what that means.

## 4. The network

| Property | Value |
|---|---|
| Software | `inferd`, built on Cosmos SDK 0.55, CometBFT 0.40 and an Ethereum-compatible virtual machine |
| Network name and number in wallets | `fliplab-1`, 35470 |
| Block time | About one second |
| Finality | A block is final as soon as it exists |
| Coin | {{ticker}}, 18 decimals, also usable as an ERC-20 in contracts |
| Validators | At least 4 at the start, at most 100, chosen by stake |
| Needed to make a block | More than two thirds of the stake |

Ethereum wallets and tools work with it. The market's contracts are the same ones as on Robinhood Chain, and they are part of the first block.

**Penalties.** A validator that signs two different blocks at the same height loses 5% of its stake and can never return with that key. One that misses more than half of the last 10,000 blocks loses 1% and is paused for at least 10 minutes. People who stake with a validator lose the same share. Unstaking takes 21 days.

**Votes.** Everyone who stakes can vote. A vote takes three days and needs a third of the stake to take part. It can change network settings and set the date of a software upgrade.

## 5. The coin

### Exchange: ten tokens for one coin

The rate is written into the vault contract and nobody can change it. It applies in both directions.

| You hold on Robinhood Chain | You receive on {{own}} |
|---|---|
| 1,000 | 100 |
| 25,000 | 2,500 |
| 1,000,000 | 100,000 |

The total shrinks by the same factor, from 1,000,000,000 to 100,000,000. Without the coins of early miners, described below, your part of the total supply would therefore be the same on the first day. The exchange itself creates no value and takes none away.

At the start, every coin has ten tokens behind it. Coins whose tokens have not been exchanged yet sit in a contract on {{own}} and leave it only when tokens are locked. The project gives itself no coins, and there is no sale and no allocation for a team or investors. There is one group that receives coins without exchanging tokens: early miners, up to 30,000,000 coins, as section 7 describes. These coins are created in addition to the 100,000,000, so there can be up to 130,000,000 at the start. That is 30% more, and everyone else's part shrinks by up to 23%. These coins have no tokens behind them, so not everyone could go back over the bridge at the same time. If the project holds tokens, it bought them or was given them, and it exchanges them like everyone else.

### New coins

{{own}} creates new coins with each block.

| Years | New coins per day | New coins in the period |
|---|---|---|
| 1 and 2 | 10,000 | 7,300,000 |
| 3 and 4 | 5,000 | 3,650,000 |
| 5 and 6 | 2,500 | 1,825,000 |
| 7 and 8 | 1,250 | 912,500 |
| 9 and 10 | 625 | 456,250 |
| After that | 312.5 | 114,062.5 in each year, without an end |

After ten years there would be about 114.1 million coins, and up to 144.1 million with the coins of early miners. This is dilution: someone who holds coins and receives no rewards owns a shrinking part of the total, about 3.5% less after the first year. The coins of early miners come on top of that.

New coins have no tokens behind them. The bridge lets out no more than came in, so if many people want to leave at once, some may have to wait until others come in.

### Who receives them

One tenth goes to validators and those who stake with them. Of that tenth, 2% first goes to a common pool that only a vote can spend. Nine tenths go to a reserve contract, which releases them like this:

| Group | Part of the release | Shared by |
|---|---|---|
| Miners | 75% | Compute delivered and settled |
| Verifiers | 10% | Equally among active verifiers |
| Buyers and brokers | 10% | Settled spending |
| Stakers in the pool | 5% | Stake |

Work between wallets that seem to belong to the same person is left out, and each exclusion is listed with its reason. The rules are simple. They miss careful cheating and can exclude honest accounts by mistake.

What a miner receives depends on how much others work, on what customers pay and on the price of the coin. We do not estimate it.

### Stakes at the start

| Role | Stake |
|---|---|
| Miner | 1,000 coins, plus a bond for declared capacity |
| Verifier | 2,500 coins, and approval by the governor |
| Outside challenger | 10 coins for each dispute |

These are planned values. They will be set again from the real price before the start, always at a tenth of the token amounts on Robinhood Chain.

## 6. The bridge

The bridge has two ends: a vault on Robinhood Chain that holds tokens, and a gate on {{own}} that holds coins.

**Before the start.**

1. Holders lock tokens in the vault. They can take them back at any time until it opens.
2. The keys of the first validators, at least four, are proposed in public. Then 48 hours have to pass.
3. The vault opens and the list of locks is final. Each person on it has their coins in the first block. Anyone can rebuild that block from public data and compare.
4. If the vault has not opened by a deadline written into it, it never can, and every lock can still be taken back.

**Afterwards.** Tokens and coins move both ways. Moving to {{own}} takes about 20 minutes, because the block on Robinhood Chain has to be final first. Moving back takes less than a minute.

**Protection.** Validators with more than two thirds of the voting power must sign each transfer. Each end pays out only up to a daily limit. A guardian key can stop payouts for three days at a time, and it cannot take anything. The signers can replace the guardian.

## 7. For people who start on Robinhood Chain

Moving is a choice. The contracts on Robinhood Chain have no end date, and work accepted there is settled there.

- **Holders** lock tokens on the bridge page and receive coins at the same address.
- **Miners** finish open work, take their stake back as section 2 describes, exchange, and register again. The stake is a tenth of the number, the same rate as for the exchange.
- **Rewards** start with the first block of {{own}}. Paid work on Robinhood Chain earns what the customer paid and nothing more. Miners can also mine {{early}} before the start, under the rules below.
- **Tokens that stay** on Robinhood Chain remain ordinary tokens. They can be exchanged later at the same rate, as long as the bridge runs.

### {{early}} for early miners

A market without miners finds no customers, and miners without customers do not stay. For 30 days from 24 December 2026, miners can therefore mine {{early}} while they wait.

**What {{early}} is.** The test token that miners earn for checked work before {{own}} starts. It is a contract on Robinhood Chain at `0x52D85Ab1DbEE6c4e3883581134Db424Ab643a329`. After each day our server puts into it what the miners earned. {{early}} cannot be sent, sold or exchanged for {{ticker}} on Robinhood Chain. We plan to give one coin for each {{early}} in the first block of {{own}}. **That network does not exist yet and has no date. If it never starts, {{early}} is worth nothing.**

**How to mine it.**

1. The miner is registered on Robinhood Chain with its full stake and serves a model of at least one billion parameters that our auditor can check.
2. Once in every hour, at a moment that is not announced, every such miner gets a new question. It has two minutes to answer. Customers go first: a miner that is busy with one misses the question.
3. Our server repeats the work of every reply and compares the fingerprints, as in an audit.
4. A reply that passes counts. One that is late, missing or unclear does not. A reply that another model made costs the {{early}} of the whole day.

**How many.** At most 1,000,000 {{early}} a day for all miners together, and at most 50,000 a day for one. Each day's {{early}} is divided by the number of passed checks. With fewer than 20 miners a part of the 1,000,000 is not given out, and it is not made up for later. After 30 days there can be no more than 30,000,000, and one miner can have no more than 1,500,000.

**Leaving costs the day.** A miner that asks for its stake back gets no {{early}} for that whole day (UTC). The stake can be free at once, and without this rule one stake could move from address to address and earn the daily limit several times.

**What the questions are for.** They are arithmetic, logic, short programs and long tables, with answers we know. They show how often each model is right and how fast miners really are, and we publish both. They are not work for customers, and no customer pays for them.

**Whose {{early}} it is.** The list and the contract name the miner. If a miner's stake belongs to a main wallet through a miner account, that wallet is meant to receive the coins.

**Several miners of one person.** Each one needs the full stake. A person with several stakes can collect several times, up to the daily limit of each. We cannot see whether two miners share one machine.

**Who decides.** The questions and the checks come from our own server, and it decides who earned what. Everyone can read each reply's result and the list, but has to trust us for them. The contract holds our server to the daily limits above. It has no owner, and nobody can change it. A miner that loses its stake for cheating loses all its {{early}}. A failed test question never costs any stake.

The list is on the [{{early}} page](/points). It is final 14 days after the last day, so that a dispute over the last paid work can still end first.

## 8. Risks

1. **No outside audit.** Neither the contracts nor the chain nor the bridge have been audited. A mistake could lose everything that is in them.
2. **Few validators at the start.** More than a third of the stake can stop the network. More than two thirds can control it and empty the bridge at the speed of its daily limit. If one company runs most of the first validators, you trust that company.
3. **Bridges are a common target.** The vault holds the tokens of everyone who moved. The bridge does not punish a validator that signs a false transfer. The defence is the two-thirds rule, the daily limit and the guardian.
4. **The project decides disputes at first.** Until three independent verifiers are active, its own key rules. Every verdict is public and waits 48 hours before a stake is taken.
5. **One key holds the control rights at first.** It can pause new work, acquit miners and, after 48 hours, change settings and choose verifiers. Whoever steals it could rule against honest miners.
6. **It needs miners and customers.** Without them nothing happens. No real GPU has run a job on the network yet.
7. **Jobs are not private.** The miner reads them, and the evidence is open to anyone with its hash.
8. **The price can fall to nothing.** So can the value of a stake, which then deters less. {{ticker}} is meant for paying for compute. This paper is not an offer and not financial advice.
9. **Rules may change.** Laws on tokens and on staking differ between countries and can limit who may take part.
10. **{{early}} may come to nothing.** It depends on a network that has not started. The law in some countries may also stop us from giving coins for it, or stop you from receiving them.

## 9. What exists and what is missing

| Part | State on 24 December 2026 |
|---|---|
| Contracts of the market | Live on Robinhood Chain since 23 December 2026. On 24 December a new version with the shorter times replaced the first one, which nobody had used. No job has been done there yet |
| Miner accounts with a separate mining key | Live on Robinhood Chain since 24 December 2026. Nobody has staked through one yet |
| Chain and bridge | A public test network with four validators runs on one server, with coins of no value |
| Server setup | Rehearsed on five separate machines in a simulation. Not on rented servers |
| Fingerprints on GPUs | Measured for two small models on one kind of card |
| Miner software on a GPU | Passed two tests on a rented card. It has not served a customer yet |
| Outside audit | None |
| {{early}} for early miners | Started on 24 December 2026, for 30 days. The token contract is on Robinhood Chain since that day. No coins have been given. The step that puts them into the first block is not built yet |
| Software upgrade of a running network | Not rehearsed |
| Block explorer | None |

We give no date. These come first: a real GPU miner that serves customers, four validators on separate servers, and at least a week on a test network with failures and an upgrade. An outside audit is recommended before large sums are at stake.

## 10. Where to check

- Website: [www.fliplab.ink](https://www.fliplab.ink). Contract addresses are published there and nowhere else first.
- News: [x.com/fliplabink](https://x.com/fliplabink)
- We never write to you first and never ask for your key or your words.
