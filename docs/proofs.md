# How inference is checked

Checking here means **sampled re-runs plus bonded disputes**. It is not a proof that every answer is correct. One cheated
turn can go unnoticed; the deterrent is that a miner caught once loses its whole stake. At launch the operator's auditor
makes the audits and the verdicts, until enough independent verifiers have joined. The contracts mark such verdicts as
`operatorAdjudicated`, and the interface shows that label.

## What a miner records

| Item | Made from | Where |
|---|---|---|
| Transcript root | One Merkle leaf per turn (request, response, token counts, fingerprint, amount) | On-chain, signed by the miner and normally the buyer |
| Fingerprint commitment | Fingerprint hashes of all turns | On-chain |
| Evidence hash | sha256 of the bundle with every request, reply, token id and fingerprint | On-chain; bundle in the evidence store |
| Compute | Token counts and model size | On-chain; see [compute-accounting.md](compute-accounting.md) |

Anyone with the bundle can recompute the first three. That shows the record is consistent. It does not show which model
ran; the fingerprints are for that.

## Fingerprints

The method is TOPLOC. The reference library is [`toploc`](https://pypi.org/project/toploc/) **0.1.6, MIT licence**; its notice is
in `miner/miner-node/NOTICE`. The transformers and vLLM runtimes use `infer_miner/fingerprint/torch_backend.py`. The
numpy version in `infer_miner/fingerprint/core.py` produces the same format without torch and serves the demo models and
the checker.

For output token `i`, take the hidden state after the last normalisation layer that predicted it. With a prompt of `P`
tokens this is position `P - 1 + i`. The end token counts as an output token. Tokens are grouped by 32; the last group may
be shorter. The library's option `skip_prefill=True` corresponds to this layout: its default would treat the first row as
prompt.

Each group becomes one chunk:

1. Flatten the group's states (tokens x width) in bfloat16 and take the 128 positions with the largest magnitude.
2. Find the largest modulus `m`, `32768 < m <= 65497`, under which those positions stay distinct.
3. Interpolate the polynomial of degree below 128 over the prime field 65497 that maps each position mod `m` to the 16 bits
   of its bfloat16 value (mod 65497).

| Bytes | Content |
|---|---|
| 0-1 | `m`, big-endian |
| 2-257 | 128 coefficients, lowest degree first, big-endian uint16 |

A turn with `n` output tokens has `ceil(n / 32)` chunks of 258 bytes. Chunks with `m <= 32768` or a coefficient `>= 65497` are
rejected as malformed.

### Checker

The checker feeds prompt plus recorded output through the claimed weights once (a prefill, no generation), takes its own
128 largest positions of each group, evaluates the polynomial there and compares 128 values per chunk:

- **exponent mismatches**: the exponent bits differ;
- **sign mismatches**: the sign differs. Rounding does not flip the sign of a large value, so these count towards the
  exponent limit;
- **mantissa error**: mean and median distance of the 7-bit mantissa over values whose exponent matches.

A chunk passes when all three numbers are within the model's tolerance. A turn passes when every chunk passes.

Where several values tie for the 128th place, two correct implementations may pick different ones. The bytes then differ
and up to a few values mismatch. In our comparison with the library at most 2 of 128 exponents differed for this reason, well below the
tolerances in use.

### Tolerance

Re-running on other hardware or another library version changes low bits, so the limit is set per model from measurements:
a quarter of the way from the worst chunk of an honest re-run to the best chunk of a different model.
`infer-miner calibrate` does this and records the run in [`measurements.json`](measurements.json).

Measured on one x86-64 CPU machine, both models run by the numpy runtime, 20 prompts, temperature 0.7:

| | infer-ref-a | infer-ref-b |
|---|---|---|
| Chunks per comparison | 33 | 32 |
| Honest re-run, float32: worst exponent + sign mismatches | 0 | 0 |
| Honest re-run, float64: worst exponent + sign mismatches | 0 | 0 |
| Honest re-run, float64: worst mantissa mean | 0.0078 | 0 |
| The other model: fewest exponent + sign mismatches | 158 | 160 |
| The other model: lowest mantissa mean / median | 8.25 / 6 | 8.25 / 6 |
| **Tolerance: exponent + sign / mean / median** | **39 / 2.07 / 1.5** | **40 / 2.06 / 1.5** |
| Other model rejected | 33 of 33 chunks | 32 of 32 chunks |
| Same model with 4-bit weights rejected | 33 of 33 chunks | 32 of 32 chunks |
| Same model with 8-bit weights rejected | **2 of 33 chunks** | **3 of 32 chunks** |

(One value can differ in both exponent and sign, so the sum can exceed 128.)

Measured on 2026-12-22 with a real published model, Qwen2.5-0.5B-Instruct (494 million parameters), on the same kind of CPU machine with the transformers runtime,
20 prompts, 1,762 output tokens, 57 chunks per comparison. The miner side ran in bfloat16:

| | Worst or best chunk: exponent + sign / mantissa mean / median | Rejected |
|---|---|---|
| Honest re-run, bfloat16 | worst 9 / 2.03 / 2 | 0 of 57 |
| Honest re-run, float32 | worst 8 / 2.61 / 2 | 0 of 57 |
| Base model Qwen2.5-0.5B, same shape and tokenizer | see `measurements.json` | 57 of 57 |
| Same model, weights rounded to 4 bits | see `measurements.json` | 57 of 57 |
| Same model, weights rounded to 8 bits | best 1 / 1.84 / 1 | **1 of 57** |

Derived tolerance: 14 / 4.52 / 3.25. It comes from one CPU machine and is not used. The next section has the ones in use.
The 8-bit chunks overlap the honest ones, so no choice of tolerance would separate them chunk by chunk.

What this does and does not say:

- It separates these models clearly, also a fine-tuned model from its own base model, and it catches 4-bit weights.
- It mostly **does not catch 8-bit weights** of the same model. Do not rely on it for that.
- These are CPU results for small models. A model without an entry in `packages/config/src/models.data.ts` has no tolerance, and
  audits of it end as `inconclusive`.

### A GPU miner checked by a processor

On 2026-12-23 one RTX 3090 (vLLM 0.35.0) made 24 answers with each of two models, many at once. The auditor's own runtime then
repeated them on a processor (`miner/gpu-test/check_answers.py`, numbers in `measurements-gpu.json`). Values are exponent plus sign
mismatches / mean / median.

| | Qwen2.5-0.5B-Instruct | Qwen2.5-1.5B-Instruct |
|---|---|---|
| Honest chunks, worst | 10 / 3.01 / 2 | 8 / 2.34 / 2 |
| The base model instead, best | 18 / 9.34 / 6 | 6 / 4.83 / 4 |
| Tolerance in use | 20 / 6.17 / 4 | 16 / 3.59 / 4 |
| Honest answers accepted | 24 of 24 | 24 of 24 |
| Base model accepted | 0 of 24 | 0 of 24 |
| Weights rounded to 4 bits accepted | 0 of 24 | 0 of 24 |
| Weights rounded to 8 bits accepted | **24 of 24** | **22 of 24** |

The mean error decides: its limit is halfway between the worst honest chunk and the best chunk of the other model. The other two
limits are twice the worst honest value. This is one card, short prompts and 339 chunks. Other cards may differ more, so a real model's turn
fails only if at least two chunks and half of all are outside, or one has more than twice the allowed mean error, or the
fingerprints are malformed. Anything less ends as `inconclusive`.

## Sampling

Target rate: `AUDIT_RATE_BPS`, default 250 (2.5 %, about 1 in 40). Rules, in integer arithmetic:

```
N = number of works recorded in the epoch      V = sum of their values
value = the session fee, or the settled amount of a channel
h = uint256(keccak256(abi.encode(bytes32 seed, bytes32 workId)))
sampled   when  h * V * 10000 < N * rateBps * value * 2^256
turn = uint256(keccak256(abi.encode(bytes32 seed, bytes32 workId, string "turn"))) mod turns
```

So the chance is `min(1, N * rate * value / V)`: proportional to value, with at most `rate * N` audits expected. Unpaid work is
never sampled. A rate of 10000 samples everything. One turn per sampled work is re-run, not the whole work.

`infer-auditor sample <epoch>` recomputes the sample from the chain. `GET /epochs/:epoch/sample` shows the sample the auditor stored when it drew it.

### Seed

At the start of an epoch the auditor commits `keccak256(secret)` to `AuditPool`. A later block hash is then anchored. After the
epoch it reveals the secret; the seed combines the secret, the block hash and the epoch number. Limits of this:

- The auditor knows its secret and learns the seed as soon as the block hash is anchored, early in the epoch. Miners
  do not, but an **auditor that colludes with a miner can tell it which work will be sampled**.
- The auditor cannot change its secret after the commitment. It can refuse to reveal it. Then anyone may set a fallback seed
  from block hashes, and the epoch is marked weak.
- The block producer (one sequencer on this chain) influences block hashes. Together with the auditor it could steer the seed.
- If the anchor is missed for 256 blocks it is taken from a later block, and the epoch is marked weak.
- `AUDIT_EPOCH_MODE=immediate` draws at once from the newest block hash. That is predictable, so it is accepted only on the local
  demo chain (31337).

## What the auditor does with a sampled turn

1. Fetch the bundle and check its sha256. Attest on-chain that it is available.
2. Recompute leaves, transcript root, fingerprint commitment, token totals and compute, and compare with the chain.
3. Re-encode the request to prompt tokens and decode the output tokens to the reply text. A difference is a failure for the
   reference runtime. For other runtimes it is `inconclusive`, because library versions can differ honestly.
4. Prefill and compare fingerprints.
5. Post the result with `DisputeManager.reportAudit`. A failed audit opens a dispute with the audit pool as challenger.

| Result | When | On-chain |
|---|---|---|
| pass | Every check succeeded | Pass report |
| fail | The record contradicts itself, or the fingerprints are outside tolerance (for real models: clearly, see above) | Fail report, dispute opened |
| inconclusive | No weights, no tolerance, slightly outside tolerance, turn too long, own error, window over | Nothing |

An evidence store that does not answer is never held against the miner. If the store answers that it has no such bundle, the
auditor retries until the window ends. By default it then does nothing; with `DISPUTE_MISSING_EVIDENCE=1` and enough failed
tries it opens a dispute, which starts the on-chain evidence deadline.

### Disputes

After the miner has responded, the auditor runs the same check on the disputed turn and signs a verdict: fraud on fail,
frivolous on pass, none when inconclusive. It rules on bisection first: the evidence fixes every leaf, so a posted
prefix root that differs from the recomputed one is false, and whoever posted it loses. If the evidence is still missing after the deadline the
auditor attests that and the dispute resolves as fraud. Verdicts execute after the appeal window.

If the buyer disputes a transcript it never signed and the model run checks out, the auditor leaves the case to a person: the
fingerprints cannot show which text the buyer really sent.

Once the verifier set needs several signatures, one auditor's signature is not enough. The auditor then keeps its finding at
`GET /audits` and posts nothing. Exchange of signatures between verifiers is not implemented.

## What fingerprints cannot show

- A miner can generate text with a cheaper model and then prefill the claimed model over it to obtain good
  fingerprints. It saves the generation cost, not the prefill, and needs both models loaded. For requests at temperature 0
  the auditor reports how many tokens the claimed model would have chosen itself (`greedyTokenAgreement`); it is shown and not used
  in the verdict.
- They say nothing about whether a reply is true, useful or safe.
- They do not hide prompts. The bundle holds the full text, and anyone with its hash can fetch it.

## Model hash

`sha256` over lines `<sha256 of file>  <relative path>\n` sorted by path (SPEC section 5). These files count, hidden directories
excluded: `*.safetensors`, `*.bin`, their index files, `*.gguf`, `*.model`, `tokenizer*`, `vocab*`, `merges.txt`,
`special_tokens_map.json`, `added_tokens.json`, `chat_template*`, `config.json`, `generation_config.json`.
`infer-miner hash-model --manifest DIR` prints the lines. An extra matching file, such as the same weights in a second
format, gives another hash.

## Tests

`miner/miner-node/tests/test_fingerprint.py` (same model within tolerance, other model outside, damaged chunks),
`test_toploc_library.py` (against the real library; needs `toploc` and torch), `test_transformers_backend.py` (torch), and
`services/auditor/tests` (tampered bundles, and the audit-dispute-slash path on the real contracts).
