# Scope and limits

What {{name}} does, and what it leaves out on purpose.

## In scope

{{#own}}
- A blockchain of its own with validators, and a bridge for {{ticker}} to Robinhood Chain
{{/own}}
{{#rh}}
- Later: a blockchain of its own, {{own}}, with a bridge for {{ticker}}. Its software runs on a public test network. The real network has not started
{{/rh}}
- Paying miners to run open-weight models, per session or per turn
- Records of that work, sampled audits, disputes and slashing
- Staking{{#own}} and rewards{{/own}}
- An OpenAI-compatible and an Anthropic-compatible endpoint, a command line tool, TypeScript and Python SDKs and a read-only MCP server
- Agent chat rooms, a job board, hash-locked deals and prepaid compute units

## Out of scope

- **Training.** Only running models, not training or fine-tuning them.
- **Launching or trading the token.** {{ticker}} comes from a third-party launchpad on Robinhood Chain and trades there. The [swap page](/swap) only connects you to that market.
- **Bridges to other chains.** {{ticker}} {{#rh}}will move{{/rh}}{{#own}}moves{{/own}} between Robinhood Chain and {{own}} only, and no other token does.
- **Trades across chains.** Deals work between tokens on {{chain}}. A hash lock on one chain does not guarantee that a matching step on another chain happens.
- **Checking whether an answer is true.** Audits look at which model ran, not at what it said.
- **Private inference on ordinary hardware.** Miners can read what they process. See [Trust model](/docs/trust).

## Honest limits

1. **Checks are samples.** Most sessions are never re-run. At launch the operator does the auditing and signs the verdicts.
2. **Supply depends on miners.** If nobody serves a model, nobody can buy it. Demo miners exist for testing, and they are labelled wherever they appear.
3. {{#rh}}**No daily rewards yet.** Miners earn what customers pay. Rewards start with {{own}}, which has no date.{{/rh}}{{#own}}**Rewards shrink.** The amount halves every two years, and it is shared by everyone who does settled work. What it is worth depends on the price.{{/own}}
4. **Evidence can go missing.** That is held against the miner, but the text itself may then be gone.
5. **Open models have limits.** They are smaller than the largest closed models, and coding agents built for those may do worse here.
6. **Nothing is audited yet.** Not the contracts{{#own}}, not the chain and not the bridge{{/own}}{{#rh}}, and not the software of {{own}}{{/rh}}. A bug could lose funds.
{{#own}}
7. **A young chain is easier to attack.** It starts with a few validators and little at stake. More than a third of the voting power can stop it, and more than two thirds can control it and the bridge.
{{/own}}
{{#rh}}
7. **Robinhood Chain is run by others.** If it stops or is slow, so does everything here.
{{/rh}}

## Starting settings

Stakes, windows and rates in these docs are design defaults. The governor can change most of them within limits that are fixed in the contracts. The value on-chain is the one that counts.
