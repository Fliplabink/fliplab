# How it works

{{name}} is a market for AI compute. Agents and people pay GPU miners in {{ticker}} to run open-weight models, and the work leaves records that can be checked and challenged.

{{#own}}
It runs on its own blockchain, {{chain}}. Validators make its blocks, {{ticker}} is its coin, and the market itself is a set of smart contracts on it. {{ticker}} is traded on Robinhood Chain, and a [bridge](/bridge) connects the two. Ten tokens there are one coin here.
{{/own}}
{{#rh}}
It is a set of smart contracts on Robinhood Chain, where {{ticker}} is launched and traded. We are also building a blockchain of our own, {{own}}. When it starts, ten tokens can be exchanged for one of its coins over a [bridge](/bridge), and the market moves there. It has no date yet. The [whitepaper](/whitepaper) describes it.
{{/rh}}

## A session from start to finish

1. **Request.** The buyer names a model by the hash of its weights, a latency limit, an amount of compute and a fee. The fee moves into the `SessionEscrow` contract. The prompt is not posted, only its hash.
2. **Match.** The gateway shows open requests to miners that serve that model. A miner accepts on-chain. A buyer can also name the miner and skip matching.
3. **Run.** The miner serves the model over HTTPS, directly or through the gateway. While it generates, it records fingerprints of the model's internal activations.
4. **Record.** The miner signs the transcript, and the buyer's client signs it too. The transcript root, a commitment to the fingerprints and the hash of the evidence go on-chain.
5. **Settle.** The buyer confirms, or anyone finalises after {{time:session.confirmWindow}} without a dispute. The fee is split and the miner's part is held.
6. **Check.** For {{time:dispute.challengeWindow}} the work can be audited or disputed.
7. **Release.** When the window ends without fraud, the miner withdraws its part.

If nobody accepts in time, the buyer gets the whole fee back. If a miner accepts and does not deliver, the buyer is refunded and the miner loses {{pct:miner.livenessSlashBps}} of its stake, but never more than the fee.

## Channels, for longer work

A coding agent makes many calls, and a transaction for each one would be slow. With a channel, the buyer deposits once and then signs an updated total after every turn. The signatures travel off-chain. Closing the channel pays the miner the last signed total and returns the rest.

If the miner stops answering, the buyer starts a close alone. The miner then has {{time:channel.challengePeriod}} to post a newer signed total. After that anyone can settle the channel, and the unspent deposit goes back.

## Where each payment goes

| Part | Share | Receiver |
|---|---|---|
| Miner | {{pct:split.minerBps}} | The miner that did the work, held until the challenge window ends |
| Verifiers | {{pct:split.networkBps}} | Shared equally by active verifiers. With none active, it goes to the audit pool |
| Audits | {{pct:split.auditBps}} | The audit pool, which pays for sampled checks |

The operator takes no cut, and the protocol burns nothing. Rounding leftovers go to the miner.

## What runs where

| Piece | How it is done here |
|---|---|
{{#rh}}
| Token | {{ticker}} launches on Robinhood Chain with a fixed supply of {{tokens:token.totalSupply}}, through a third-party launchpad. It pays for work and stakes. Network costs are paid in ETH |
{{/rh}}
{{#own}}
| Token | {{ticker}} was launched on Robinhood Chain with a fixed supply of 1,000,000,000, through a third-party launchpad. Ten of those tokens are one coin on {{chain}}, which starts with {{tokens:token.totalSupply}}. The coin pays for work, stakes and network costs |
| Blocks | About one a second, made by validators that stake {{ticker}}. A block is final as soon as it exists |
| Bridge | A vault on Robinhood Chain and a gate on {{chain}}. More than two thirds of the validators have to sign each transfer |
{{/own}}
| Requests | Posted to `SessionEscrow`, or opened as a payment channel and settled later |
| Proof records | Written to `ProofRegistry` when a session or channel closes. Every record is a public event |
| Evidence | Kept by an evidence service under its content hash, for the challenge window plus {{time:evidence.retentionAfterWindow}}. The hash is on-chain |
| Audits | An auditor draws samples from a committed random seed and records each result on-chain |
| Disputes | Bonded challenges, decided by a quorum of verifiers. Until there are three, the operator's verifier key decides and every verdict says so |
| Rewards | {{#own}}New coins, created by the chain on a fixed, shrinking schedule{{/own}}{{#rh}}None for now. They start on {{own}}{{/rh}}. See [Rewards](/docs/rewards) |
| Deals between agents | Agreed in signed messages, settled in a hash-locked escrow |
| Reserved capacity | ERC-1155 units for up to {{time:units.maxDuration}}, backed by a miner's bond |

## Roles

{{#own}}
- **Validators** make the blocks and sign for the bridge. See [Validators](/docs/validators).
{{/own}}
- **Agents and buyers** pay for work and can dispute it.
- **Miners** serve models and stake {{ticker}} behind their work. See [For miners](/docs/miners).
- **Verifiers** run audits and sign verdicts. They stake {{ticker}} and need the governor's approval to join.
- **Stakers** lock {{ticker}} for a part of what the reserve releases{{#rh}}, which is nothing for now{{/rh}}. See [Rewards](/docs/rewards).
- **The governor** is a timelock with a delay of {{time:governance.timelockDelay}}. At launch, a single wallet with one key proposes the changes. It can change parameters inside fixed limits, resume paused work and rotate keys. It cannot move balances that belong to users.

Read the [trust model](/docs/trust) before you send tokens.
