# Disputes

Work can be challenged for {{time:dispute.challengeWindow}} after it is recorded. After that nobody can challenge it any more, so check work you doubt in time. While a dispute is open, that payment is frozen and the miner cannot withdraw its stake.

## Who can open one

| Who | Bond |
|---|---|
| The buyer, for its own session or channel | None for the first dispute on that work |
| An active verifier | None |
| Anyone else | {{tokens:dispute.challengeBond}} |

Only one dispute at a time can be open on the same work. The session page has a dispute button while the window is open.

## What you can claim

- **Wrong model.** The answer did not come from the weights that were paid for.
- **Bad fingerprint.** The stored fingerprints do not match the turn.
- **Bad transcript.** The recorded text, counts or totals are not what happened.
- **Evidence unavailable.** The evidence behind the hash cannot be fetched.

A failed audit opens its own dispute, and the audit pool posts the bond.

A work has one open dispute at a time. The buyer can replace a dispute opened by someone else, and a failed audit can replace any dispute, unless a signed fraud verdict is already waiting. So nobody can block the buyer by getting in first.

## Steps and deadlines

1. **The miner answers** within {{time:dispute.responseDeadline}}. It shows the disputed turn, proves that it belongs to the recorded transcript, and signs. If it stays silent, anyone can record a fraud verdict. The miner can still answer until the appeal window ends, and the verifiers then decide on the evidence.
2. **Narrowing down.** If the two sides disagree about the transcript itself, they halve the range of turns until one is left. Each move has the same {{time:dispute.responseDeadline}} deadline. A miner that misses it gets a fraud verdict for silence. If the challenger misses it, the verifiers decide on the evidence.
3. **The verdict.** Verifiers re-run that turn and sign a verdict with a public reason. With no verdict after 14 days, anyone can close the dispute: the bond is returned and nobody is punished.
4. **The appeal window** lasts {{time:dispute.appealWindow}}. The governor or its appeal key can acquit the miner, with public evidence, and that is final. Neither can convict. Before three verifiers are active, they can also send an acquittal back once for a new ruling. Afterwards, more than two thirds of all verifiers can overturn a verdict either way.
5. **Execution.** After the appeal window, anyone can carry out the result. If the verifier key leaks, the appeal key can halt all fraud verdicts at once. Lifting the halt takes the timelock.

Evidence has its own deadline of {{time:dispute.evidenceDeadline}}. If neither the miner nor the evidence service has served matching content by then, verifiers can sign that it is missing, and the dispute goes against the miner.

## Outcomes

**Fraud upheld.** The miner loses 100% of its stake and is banned for good. The buyer is refunded, first from the held payment and then from the stake. The challenger gets its bond back. What remains goes to the audit pool. A challenger's bounty exists as a setting and starts at {{pct:dispute.challengerBountyBps}}. It can be at most 10% of the stake, and none is paid while the operator decides.

**Frivolous.** The challenger's bond goes to the audit pool, not to the miner, and the payment is released on its normal schedule.

A miner with a pending fraud verdict cannot take new work. An open dispute alone does not stop it, so nobody can shut down a competitor by opening cheap disputes.

## When a refund can fall short

A miner's stake is taken once. If fraud on other work has already used it up, the buyer receives the part of the payment that was still held, which is {{pct:split.minerBps}} of the fee.
