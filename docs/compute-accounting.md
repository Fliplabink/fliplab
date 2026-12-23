# Compute accounting

Work is counted in floating point operations (FLOPs) with one formula, method id `2pt/v1`:

```
flops = 2 * parameters * (inputTokens + outputTokens)
```

`parameters` is the number of values in the model's safetensors files. Token counts are the lengths of the token lists in the
evidence bundle. The result is stored on-chain as `flopsUsed`.

Example: `infer-ref-a` has 721,792 parameters. A turn with 20 input and 30 output tokens counts
`2 * 721792 * 50 = 72,179,200`.

## What the number is

It is an **estimate** of the arithmetic of a dense transformer: about one multiplication and one addition per parameter per
token. It is not a measurement of what the hardware did. It leaves out or misjudges:

- attention over long contexts, which grows with context length;
- mixture-of-experts models, which use only part of their parameters per token, so the formula overstates them;
- tied or unused weights: the formula counts what is stored in the files;
- cached prompts: tokens served from a cache count the same as computed ones;
- quantised weights: the same count at lower precision.

It is the same for every miner that runs the same model on the same tokens, which is what accounting needs. Do not compare it with
a GPU's advertised FLOPS.

## How it is checked

The auditor recomputes it for each sampled work from the bundle and the known parameter count. A different
recorded value fails the audit. The token counts are tied to the transcript, which the buyer normally signs too. The contract
itself does not recompute the number. Work that was never sampled carries the miner's figure, co-signed by the buyer where the
record says so.

## Where it is used

- `flopsUsed` in every recorded result, and the statistics made from it.
- `flops` in a session request: the miner derives the most tokens the buyer asks for from it and compares the fee with
  its price.

Payment does not depend on it. Turns are priced per token (SPEC section 12).
