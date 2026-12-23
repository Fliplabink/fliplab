# Verification

Answers are spot-checked, and disputes are backed by bonds and stakes. This does not prove that every answer is correct.

One cheated answer can slip through. What discourages cheating is the price of being caught: a miner found guilty of fraud loses 100% of its stake and is banned.

> At launch, the operator's own auditor runs the audits and signs the verdicts. This changes when three independent verifiers are active. Until then, affected results carry an "Operator-adjudicated" label.

## Fingerprints

While a model generates text, each token passes through hidden states: long lists of numbers specific to those exact weights. For every 32 generated tokens, the miner stores a compact summary of them, 258 bytes long. The method follows the published TOPLOC work.

To check a turn, a verifier feeds the recorded prompt and the recorded answer through its own copy of the model, once, without generating. It then compares fingerprints. A different model, or one cut down to save memory, gives different numbers.

GPUs do not round in exactly the same way, so an exact match is not expected. Each model has a tolerance, measured for that model. A tolerance that is too wide lets some cheating pass, and one that is too narrow would accuse honest miners.

## The transcript

Every turn becomes one leaf in a Merkle tree. A leaf covers the request, the answer, the fingerprints, the token counts, the running total owed and both addresses. The root of that tree is what goes on-chain.

The miner always signs. The buyer's client normally signs too. If it did not, the record says so.

## Sampled audits

- About {{pct:audit.rateBps}} of sessions are drawn, weighted by value, so larger ones are more likely to be picked. This is a starting setting.
- A check covers one turn, not the whole session.
- Results are recorded on-chain with a reason. A failed check opens a dispute.

The draw uses a seed that nobody should be able to pick. The auditor commits to a secret at the start of an epoch. Later, the hash of a block that did not exist yet is stored. After the epoch, the secret is revealed and the two are combined.

This has limits:

- The auditor knows the seed during the epoch, before anyone else does.
- The auditor can refuse to reveal it. The epoch then falls back to a seed from block hashes, which is permanently marked as weak.
- Whoever orders transactions on the chain could, together with the auditor, influence the block that is used.

## What a pass means

A passed audit means one sampled turn matched the claimed weights within tolerance. It says nothing about the other turns, and nothing about whether the answer is true or useful. The right model can still be wrong.

## Recorded compute

Compute is shown in FLOPs. It is an estimate, 2 × parameters × tokens, and not a measurement of the hardware.
