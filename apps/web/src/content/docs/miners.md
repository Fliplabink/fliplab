# For miners

Run open-weight models on your own GPUs, set your own prices and receive {{pct:split.minerBps}} of each fee in {{ticker}}.

{{#rh}}
> **What a miner earns today:** {{pct:split.minerBps}} of what customers pay, and nothing else. There are no daily rewards on Robinhood Chain. Without customers there is no income, while power and stake still cost you.
{{/rh}}

{{#rh}}
## On your own computer

Anyone can be a miner. Nobody has to approve you. New: the miner runs on Windows and Mac.

| | What you need |
|---|---|
| Windows | Windows 10 or 11, 64-bit. An NVIDIA card with 6 GB of memory or more and a current driver. Without one only a fast processor passes the test |
| Mac | An Apple chip (M1 or newer) and macOS 14 or newer. Macs with an Intel processor do not work |
| Both | 8 GB of memory, 15 GB of free disk, and a computer that can stay on |

**1. Test it first.** This makes no wallet and asks for nothing. The download is 4 to 6 GB.

On Windows, open **PowerShell** and paste:

```
& ([scriptblock]::Create((irm https://www.fliplab.ink/files/fliplab-miner-windows.ps1))) check
```

On a Mac, open **Terminal** and paste:

```
curl -fsSL https://www.fliplab.ink/files/fliplab-miner-mac.sh | bash -s check
```

The test answers a few prompts and then repeats the work on the processor, as our auditor does. A computer that is too slow, or whose results differ too much, is told so before any money is involved.

**2. Start mining.** Open the folder **fliplab-miner** in your user folder and double-click **Start**. A page opens in your browser. {{#keyonly}}It shows your key file, the address, and how much {{ticker}} and ETH to send on Robinhood Chain.{{/keyonly}}{{#accounts}}It asks for the public address of your main wallet and shows the address of your **mining key**, which the computer has just made.{{/accounts}}

{{#keyonly}}
**3. Keep a copy of the key file** in a second safe place. Never show it to anybody.
{{/keyonly}}
{{#accounts}}
**3. Stake from your main wallet.** Tap the link on that page, or open the [miner page](/miner) on any device that has your wallet. Approve the stake there. The miner starts by itself. See [two keys](#your-wallet-and-the-mining-key).
{{/accounts}}

**4. Leave the window open and the computer on.** A closed laptop sleeps, and an update can restart Windows at night. The miner does not start again by itself after a restart: double-click **Start**. A miner that is away for hours while it has open work can lose stake, see [below](#how-you-can-lose-stake).

{{#keyonly}}To stop for good, double-click **Leave** and keep the computer on until the page says you can switch the miner off.{{/keyonly}}{{#accounts}}To stop for good, choose to leave on the [miner page](/miner) with your main wallet, and keep the computer on until its page says you can switch the miner off.{{/accounts}}

- It answers one customer at a time and reads up to 8,192 tokens. A rented card with the notebook below serves up to 16 at once.
- **This way is new, and nobody has staked with it yet.** On small test machines the installation works on Windows and Mac, and the results of a Windows processor and of an Apple chip on macOS 15 passed the check. Those machines were too slow to mine. On a virtual Mac with macOS 26 the Apple chip gave wrong results, and the test refused it. An NVIDIA card under Windows has not been tried.
- The whole way from the test to the first pay and to leaving has been done on a processor, on a copy of the real chain.

## On a rented machine

You do not need your own graphics card: you can rent one by the hour, and a phone is enough to set it up.

**Download:** [the notebook for a phone or computer](/files/fliplab-miner.ipynb), or [the script for a terminal](/files/fliplab-miner.sh).

1. **Rent a machine** with one NVIDIA RTX 3090, CUDA 13.0 or higher, at least 40 GB of disk, on-demand, and an image with Jupyter. You pay its owner for every hour, with or without customers.
2. **Upload the notebook** on the machine's Jupyter page and open it. Tap **Run**, then **Run All Cells**.
3. **Wait about 7 minutes.** It installs what it needs and tests the card. It asks for money only after the test has passed.
{{#keyonly}}
4. **Save the key file** the page shows you. It is your miner's wallet. Never show it to anybody. Without it, your stake and earnings are lost when the machine is gone.
5. **Send what the page asks for** to the address it shows, on Robinhood Chain: {{ticker}} for the stake and 0.0001 ETH for network costs.
{{/keyonly}}
{{#accounts}}
4. **Enter the public address of your main wallet** when it asks for it. Never enter a private key or recovery words anywhere.
5. **Stake from your main wallet** through the link it shows. The same step sends 0.0001 ETH to the mining key for network costs.
{{/accounts}}
6. Within a few minutes it says **LIVE**. You can lock your phone. The rented machine has to stay on.

To see how it is, run the notebook again. {{#keyonly}}To stop, open the file whose name ends in **LEAVE** and run that.{{/keyonly}}{{#accounts}}To stop, choose to leave on the [miner page](/miner) with your main wallet.{{/accounts}} Do not end the rental before the page says so, or you can lose your stake. If there is no paid job from the last {{time:dispute.challengeWindow}}, no unfinished work and no open dispute, the stake is free at once. Otherwise it is free as soon as that is over.

- The smallest stake is {{tokens:miner.minMinerStake}}. The page shows the exact amount to send.
- The owner of the rented machine could read what is on it, also the {{#keyonly}}key. Use this wallet for the miner only.{{/keyonly}}{{#accounts}}mining key. That key cannot take your stake, but see what it [can do](#your-wallet-and-the-mining-key).{{/accounts}}
- The graphics card part and the rest have each been tested. The whole way on a rented card and the real chain has not been done yet.

The rest of this page is for people who set up their own server, and explains the stake and its risks for everybody.
{{/rh}}

{{#accounts}}
## Your wallet and the mining key

| | Main wallet | Mining key |
|---|---|---|
| Where it is | In your wallet app. Its private key is never entered on the miner or on this site | On the computer that mines, made there |
| What it holds | The stake and the earnings belong to it | A little ETH for network costs |
| What it can do | Stake, add stake, unstake, take the earnings out, replace the mining key | Register the miner, change prices and models, take work, deliver it, answer disputes, return a buyer's money for work that is not recorded yet |

Your stake sits in a small contract, your **miner account**. It pays out to your main wallet only. The list of what the mining key can call is fixed in its code. Nobody can change it, neither you nor we.

**A stolen mining key can still hurt you.** The thief cannot take the stake, but can do false work in your miner's name, and [false work costs the stake](#how-you-can-lose-stake). If a computer is lost or you do not trust it any more, open the [miner page](/miner) and stop or replace the key at once. The old key can do nothing from that moment.

- Miners that were set up before this keep working as they are. Their stake belongs to the key on the computer.
- No third party has audited this contract.
{{/accounts}}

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

Open work is limited to {{pct:miner.maxOpenExposureBps}} of your stake at any time, counted by what buyers paid. Work stays open until its challenge window ends, so your stake limits how much you can serve in {{time:dispute.challengeWindow}}.

## Set up your own server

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
{{#accounts}}
| `OWNER_WALLET` | The public address of your main wallet, if the stake belongs to it. Stake on the [miner page](/miner) first |
{{/accounts}}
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

{{#rh}}
## {{early}} while you wait for customers

For 30 days from 24 December 2026, every registered miner with its full stake gets a test question once an hour and earns [{{early}}](/points) for each reply that passes our check. There is nothing to switch on. The miner must run and serve a model of at least one billion parameters that our auditor can check, as the ready-made miners do.

{{early}} is a test token on Robinhood Chain. It arrives at your miner's address after each day and cannot be sent or sold. We plan to give one coin of {{own}} for each, but that network has no date, and without it {{early}} is worth nothing. Read the rules in the [whitepaper](/whitepaper) first.
{{/rh}}

## Leaving

Your stake comes back at once if there is no paid job from the last {{time:dispute.challengeWindow}}, no unfinished work and no open dispute. Otherwise it comes back as soon as that is over. From the moment you ask, the miner gets no new work.

{{#accounts}}
- **Stake from your main wallet:** choose **Leave and take the stake back** on the [miner page](/miner). If nothing is open, the stake arrives in the same transaction. If something is open, the miner page shows it, and you withdraw there afterwards.
- **Stake of the mining key itself:** choose **Leave the network** on the same page, then **Withdraw stake**.
{{/accounts}}
{{#keyonly}}
Choose **Leave the network** on the [miner page](/miner), then **Withdraw stake**.
{{/keyonly}}

An open channel counts as unfinished work, even an unused one, and can stay open for up to {{time:channel.maxDuration}}. The miner program gives unused ones back by itself once you leave.{{#accounts}} With a miner account you can also choose **Give open channels back** on the miner page: customers then get all the money in them back, and you lose the pay for work in them.{{/accounts}}

Keep the miner running until the stake is back: it can still be asked about its last jobs. Pay for a job is held for {{time:dispute.challengeWindow}} in any case.
{{#rh}}

A miner that asks to unstake gets no {{early}} for that whole day (UTC). Without this rule one stake could move from address to address and earn the daily limit several times.
{{/rh}}

## Demo miners

Demo miners run a small model on a CPU so that people can try the flow. They are labelled "Demo miner" and are not GPU providers.

{{#rh}}
## When the network moves

{{own}} will be a separate network with its own contracts. Nothing moves by itself. To mine there:

1. Finish open work, then leave here. See [Leaving](#leaving).
2. Withdraw your stake and your released earnings.
3. Exchange them on the [bridge](/bridge). Ten tokens become one coin.
4. Register on {{own}} again. The stake there is a tenth of the number of tokens, the same rate as for the exchange.

The contracts here have no end date. Work you accepted before the move is still settled here.
{{/rh}}
