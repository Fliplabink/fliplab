# Trust model

What you rely on when you use {{name}}, and what limits the harm if that trust is misplaced.

> The contracts{{#own}}, the chain and the bridge{{/own}} have not been audited by a third party. Use amounts you can afford to lose.

## Who you trust with what

| Part | Who is trusted | What limits it |
|---|---|---|
| Payments | The contracts, which hold escrow and channel deposits | Timeouts refund buyers. Only a total signed by the buyer moves channel funds. There is no function that lets an administrator withdraw user funds |
| Proofs | The miner's signature, and the verifiers who check samples | Fingerprints, transcripts signed by both sides, sampled re-runs, bonded disputes, and the loss of 100% of the stake for proven fraud |
| Verdicts | A quorum of verifiers, or the operator before that quorum exists | Evidence and reasons are public, challengers post bonds, and {{time:dispute.appealWindow}} must pass before a stake is taken |
| Evidence | The evidence service and the miners | Hashes are on-chain, so altered content is detected. Anyone can upload matching content again. Failing to serve it counts against the miner |
| Token | The third-party launchpad whose code created it | Supply on Robinhood Chain is fixed, there is no owner and no mint function. Our contracts hold no special right over it |
{{#rh}}
| Blocks | Robinhood Chain and whoever runs it | Nothing on our side. If it stops, everything here waits |
| Rewards | Nobody yet. The reserve is empty here | Rewards start on {{own}} |
{{/rh}}
{{#own}}
| Blocks | The validators of {{chain}} | More than two thirds of the voting power must agree on each block. Signing two different blocks costs stake |
| Network settings | Everyone who stakes, by vote. Large holders decide | A vote takes three days and needs a third of the stake to take part. It cannot change the creation of new coins |
| Bridge | The same validators | More than two thirds must sign a transfer. A daily limit slows a theft down, and a guardian key can stop payouts for three days at a time |
| Rewards | The chain, which creates the coins, and the key that posts the lists | The schedule is part of the software. Only new software, run by the validators, can change it |
{{/own}}
| Gateway | The operator, who runs matching | It is a convenience. You can open a channel with a miner directly on-chain, and the gateway cannot move funds |

## Your prompts are not secret

- The miner reads your prompt and your answer. It has to, to run the model.
- If you go through the gateway, they pass through the operator's server.
- The evidence for a session contains the full text. The evidence service hands it to anyone who asks for its hash, and that hash is public. This is what makes independent checks possible.

Do not send passwords, private keys, personal data or anything you would not publish. The confidential option needs attested hardware. It is not offered unless an attestation verifier has been set up.

## Where the token comes from

{{ticker}} was not created by our contracts. A third-party launchpad created it with a fixed supply of 1,000,000,000, and nobody can mint more there.{{#own}} Ten of those tokens are one coin on {{chain}}.{{/own}} The launch gives its creator no tokens. If the project holds any, it bought them or was given them, like anyone else.

- We did not write the launchpad's code and we do not control how the token trades there.
- A launchpad can pay the wallet that launched a token a part of its trading fees. That happens outside our contracts.
- Holders can burn their own tokens. The protocol never burns.
- Stakes, bonds and fees are set as token amounts. When the price moves, what they are worth moves too. If the token becomes very cheap, a stake deters less.

## What the operator can do today

- Run the audits and sign the verdicts, until three independent verifiers are active.
- Approve or remove verifiers, through the governor.
- Pause new sessions and channels. Refunds, claims and delayed withdrawals keep working.
- Post reward lists, which can be cancelled during the review period.
- Change parameters within the limits written into the contracts, after a delay of {{time:governance.timelockDelay}}.
- Acquit a miner during the appeal window, with public evidence, or send an acquittal back once for a new ruling. The appeal key cannot convict.
- Halt all fraud verdicts at once. Lifting the halt takes the timelock.
- Move audit money that is not needed into the reward reserve, at most half per step, through the timelock.

> At launch, one wallet with a single key holds the governor, appeal and pause rights. It is not a multisig. Whoever gets hold of that key can pause new work, cancel reward lists, halt verdicts and acquit cheating miners at once. After the delay, they could also put in their own verifiers and rule against honest miners, or post false reward lists. No function lets them withdraw escrow, channel deposits or stakes directly, but with verifiers of their own they could pay themselves a bounty of up to 10% of each stake they take. The plan is to move these rights to a multisig. The [contracts page](/contracts) links to the governor contract, where you can check who holds them.

An operator that signs a false verdict could cost an honest miner its stake. The appeal window and the public reason make that visible. Until independent verifiers join, they do not make it impossible.

## Limits worth knowing

{{#own}}
1. The chain is new and starts with a few validators. Until many independent people run them, whoever runs those few can stop the chain, reorder transactions, or empty the bridge at the speed of its daily limit.
{{/own}}
{{#rh}}
1. When {{own}} starts, it starts with a few validators. Until many independent people run them, whoever runs those few can stop it, or empty the bridge at the speed of its daily limit. Tokens you do not move over are not exposed to that.
{{/rh}}
2. Checking starts with samples. Audits and bonded disputes deter cheating and do not prove every answer correct.
3. It needs people with GPUs. Without real miners there are only demo miners, and those are labelled.
{{#own}}
4. New coins are created as rewards. They make up a growing part of the supply on {{chain}} and have no token behind them on Robinhood Chain. No more can leave through the bridge than has come in.
{{/own}}
{{#rh}}
4. New coins are created as rewards on {{own}} once it runs. That dilutes everyone who holds coins there. The supply on Robinhood Chain stays fixed.
{{/rh}}
5. Evidence depends on the evidence service and on miners. Tampering can be detected, and missing evidence counts against the miner.
6. Open-weight models are smaller than the largest closed ones. Coding agents may give simpler answers.
7. A hash lock does not guarantee that both sides of a trade across two chains go through.
