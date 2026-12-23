# For miners

Run open-weight models on your own GPUs, set your own prices and receive {{pct:split.minerBps}} of each fee in {{ticker}}.

{{#rh}}
> **What a miner earns today:** {{pct:split.minerBps}} of what customers pay, and nothing else. There are no daily rewards on Robinhood Chain. Without customers there is no income, while power and stake still cost you.
{{/rh}}

## Before you start

- A machine with an NVIDIA GPU that fits your model. The network does not publish hardware recommendations it has not measured, so test your model and context length first.
- A public HTTPS address of up to {{num:miner.maxEndpointBytes}} characters that reaches the machine. Without one, set `RELAY_URL` to the marketplace's server: customers' requests then come through it. It can read them, but it cannot change a request or an answer unnoticed.
- A separate wallet for mining, with {{#own}}{{ticker}} on {{chain}} for the stake and network costs. Bring it over with the [bridge](/bridge).{{/own}}{{#rh}}{{ticker}} for the stake and a little ETH for network costs, both on Robinhood Chain.{{/rh}} The key sits on a server, so do not reuse your main wallet.

## Stake

| Part | Amount |
|---|---|
| Base stake | {{tokens:miner.minMinerStake}} |
| Capacity bond | {{tokens:miner.capacityBondPerGn}} for each unit of capacity you declare (GN on the console) |

These are token amounts, so what they are worth moves with the price. The value on-chain is the one that counts. You buy the tokens yourself: the project has none to hand out.

Open work is limited to {{pct:miner.maxOpenExposureBps}} of your stake at any time, counted by what buyers paid. Work stays open until its challenge window ends, so your stake limits how much you can serve per week.

## Set up

1. Install the node from the source code:

```
cd miner/miner-node
pip install -e ../../packages/sdk-py -e '.[gpu]'
```

2. Check the machine. This needs no wallet and no stake. It loads your model, answers a few prompts, measures the speed and checks the fingerprints the way an audit would:

```
infer-miner doctor my-model=/path/to/weights@vllm
```

3. Put these in the environment. The key never belongs in a file you commit.

| Variable | What it is |
|---|---|
| `CHAIN_ID`, `RPC_URL`, `DEPLOYMENTS_JSON` | The network and its contract addresses |
| `MINER_PRIVATE_KEY` | The key of your mining wallet |
| `MODELS` | The models you serve |
| `PUBLIC_ENDPOINT` or `RELAY_URL` | Your HTTPS address, or the server that passes requests on to you |
| `EVIDENCE_URL` | The evidence service |
| `PRICE_INPUT_PER_M`, `PRICE_OUTPUT_PER_M` | Prices per million tokens, in the smallest unit of {{ticker}} |

4. Run `infer-miner run`. It registers if you have not done so, or you can register on the [miner console](/miner) first. After that it sends heartbeats, takes requests it can serve, signs transcripts, uploads evidence and answers disputes.

A model is listed by the hash of its weight and tokenizer files. If your files differ from the listed ones, audits will fail.

## Getting paid

Your share is held until the challenge window ends, {{time:dispute.challengeWindow}} after the work is recorded. The node withdraws it for you, and the console has a button for it too. Verifiers can release a payment earlier after checking it.

## How you can lose stake

| What happened | What it costs |
|---|---|
| You accepted a session and did not deliver in time | {{pct:miner.livenessSlashBps}} of your stake, at most the fee of that session, and the buyer is refunded |
| You did not answer a dispute within {{time:dispute.responseDeadline}} | It counts as fraud: 100%, unless you answer before the appeal window ends |
| You could not serve the evidence for disputed work | It counts as fraud: 100%, after the appeal window |
| You served another model, or a cut-down one | 100% and a permanent ban |

Two of these can happen to an honest miner whose machine is down. Keep the node running, or watched, for as long as any work is in its window, and keep a copy of your evidence.

## Leaving

Request the unstake on the console. You take no new work from then on. After {{time:miner.unstakeDelay}}, and once no work or dispute is open, you can withdraw.

## Demo miners

Demo miners run a small model on a CPU so that people can try the flow. They are labelled "Demo miner" and are not GPU providers.

{{#rh}}
## When the network moves

{{own}} will be a separate network with its own contracts. Nothing moves by itself. To mine there:

1. Finish open work, request the unstake here and wait {{time:miner.unstakeDelay}}.
2. Withdraw your stake and your released earnings.
3. Exchange them on the [bridge](/bridge). Ten tokens become one coin.
4. Register on {{own}} again. The stake there is a tenth of the number of tokens, so it is the same part of the supply.

The contracts here have no end date. Work you accepted before the move is still settled here.
{{/rh}}
