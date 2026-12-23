# Validators

Validators make the blocks of {{own}} and sign transfers over the bridge.
{{#rh}}

> {{own}} has not started yet. This page describes how it will work, and nobody can become a validator of the real network today.
{{/rh}}

## What it takes

- A server that is always on, with a steady connection. Staying offline for long removes you from the set until you come back.
- {{ticker}} on {{own}} to stake. The 100 validators with the most stake make blocks.
- Two keys next to the server: one signs blocks, one signs for the bridge. The key that holds your stake should not be on the server.

The network has not measured which hardware is needed, so test before you stake.

## Set up

Build the node from the `chain` folder of the source code, then:

```
inferd init <name> --chain-id fliplab-1
```

Put the published `genesis.json` into the `config` folder and set the published peers. Before the first block, everyone can rebuild that file from the swap list and compare:

```
inferd genesis fetch-swap swap.json --robinhood-rpc <address> --vault <vault>
inferd genesis build swap.json contracts.json
```

Start the node, let it catch up, then create your validator with the staking commands of `inferd tx staking`.

## The bridge program

Every validator runs it next to the node. It watches both networks and signs only what it has seen itself:

```
inferd bridge --vault <vault> --gate <gate> --key-file bridge.key --robinhood-rpc <first> --robinhood-rpc <second>
```

Give it RPC servers from different operators. If they disagree, it signs nothing. The bridge key needs a small amount of coins, because signatures are published on {{own}}. Name the key with `setBridgeKey` on the gate, sent from your operator address.

## What you can lose

| What happened | What it costs |
|---|---|
| You signed two different blocks at the same height | 5% of the stake, and you can never validate with that key again |
| You missed more than half of the last 10,000 blocks | 1% of the stake, and a pause of at least 10 minutes |

People who stake with you lose the same share. Unstaking takes 21 days.

## Votes

Everyone who stakes can vote on proposals. A vote takes three days and needs a third of the stake to take part. It can change network settings such as fees, penalties and the number of validators, spend the common pool, and set the date of a software upgrade. A delegator who does not vote is counted with their validator.

## What you receive

Network fees and one tenth of the new coins, shared by stake. 2% of that goes to a common pool first, and only a vote can spend it. You keep a commission of what your delegators receive, at least 1%.
