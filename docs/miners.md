# Running a miner

A miner serves models over HTTP, records fingerprints, and locks a stake that it loses entirely when fraud is proven.

## Status of the runtimes

| Runtime | For | State |
|---|---|---|
| `reference` | The two built-in demo models, CPU | Tested, including against the contracts on a local chain |
| `transformers` | Any causal language model that Hugging Face transformers loads | Tested on CPU with small randomly initialised Llama models only |
| `vllm` | GPU production use, tool calls | **Passed [`gpu-test.md`](gpu-test.md) on one RTX 3090** (2026-12-22 and 2026-12-23, `measurements-gpu.json`), the second time with many turns at once. Not yet run as a registered miner. Before that, run with the real vLLM 0.35.0 engine on a CPU only (own build, torch 2.15): serving, fingerprints, repeat check, tool call parsing, two engines one after the other |

Before staking, run `infer-miner doctor` and then `infer-miner calibrate` on your machine. [`gpu-test.md`](gpu-test.md) describes a
packaged test of both on a rented GPU. The short way to a miner on a rented machine, also from a phone, is [`one-file-miner.md`](one-file-miner.md).

**No miner can register yet.** The contracts are not deployed on mainnet. `doctor`, `hash-model` and `calibrate` need no contracts, so a machine can be prepared now.

### Which GPU fits which model

Measured with the [GPU test](gpu-test.md) on one rented machine, on 2026-12-23. Other cards and models have not been measured. The numbers are in `measurements-gpu.json`.

| GPU | Model | Peak memory | Tokens per second: 1, 8, 32 customers at once |
|---|---|---|---|
| RTX 3090, 24 GB | Qwen2.5-0.5B-Instruct | 22.2 GiB | 408, 2,105, 1,752 |
| RTX 3090, 24 GB | Qwen2.5-1.5B-Instruct | 22.2 GiB | 192, 1,135, 1,347 |

vLLM takes most of the card's memory for its cache whatever the model needs, so a smaller card can do as well.

### Requirements of the vLLM runtime

The version is pinned to vLLM 0.35.0, because the node uses parts of vLLM that change between releases. Its published packages are built for
CUDA 13.0: they need NVIDIA driver 580 or newer and a GPU of compute capability 7.5 or higher (RTX 20 series, T4 or newer). The
installation takes about 9 GB of disk space without a model.

### Many turns at once

vLLM works on up to `MAX_CONCURRENT_TURNS` turns together (32 by default). The node reads the hidden states between the forward pass and
the choice of the next token, and finds the rows of a turn by its request and position. Speculative decoding is refused.
On the RTX 3090 the 0.5B model made 408 tokens/s for one customer, 2,105 for 8 at once and 1,752 for 32 at once. The 1.5B model made 192, 1,135 and 1,347.
With 32 at once, making the proofs costs more than half of the speed, and the first words come after about a second, at worst after 5 to 7.
If vLLM's compiled mode fails on your card, set `VLLM_OPTIONS={"enforce_eager": true}`.

## Set up

```
pip install ./packages/sdk-py './miner/miner-node[gpu]'      # or [transformers], or no extra for the demo models
infer-miner download Qwen2.5-0.5B-Instruct --to /models       # the exact files of a model we have the hashes of
infer-miner doctor my-model=/models/my-model@vllm            # GPU, disk, model, speed, fingerprints. No wallet, no chain
infer-miner hash-model /models/my-model                      # model hash, parameters, context length
infer-miner run
```

`doctor` serves a few prompts and checks their fingerprints as an auditor would. It ends with an error if the machine cannot do the work. `--json` prints the full report. It says nothing about
earnings, and it does not test your public address.

`run` registers the miner when needed (stake, endpoint, models, prices), brings an existing registration in line
with the configuration, and then serves. `infer-miner register` does only the first part. The wallet needs the stake in the
network token and ETH for gas. On mainnet the token is bought on the open market: the project has none to hand out, and there is no faucet.

Put a TLS proxy in front: outside the local chain `PUBLIC_ENDPOINT` must be `https`. Without a public address, set `RELAY_URL` to the marketplace's
server instead. The node then opens one connection to it, and customers reach the node at `<RELAY_URL>/m/<your address>`. That server can read what passes
through it and must be up, but it can change nothing unnoticed. Set `HOST=127.0.0.1` in that case. Keep `DATA_DIR` on a disk with a backup. It holds
the journal with the signed states you are paid by and the turns you need to answer a dispute. **Without the journal you
cannot answer disputes, and an unanswered dispute counts as fraud.**

## Environment

| Variable | Meaning | Default |
|---|---|---|
| `CHAIN_ID`, `RPC_URL`, `RPC_FALLBACK_URL` | Chain and RPC | first two required |
| `DEPLOYMENTS_JSON` | Path or text of `deployments/<chainId>.json` | required |
| `START_BLOCK` | First block to read events from | from the deployment |
| `MINER_PRIVATE_KEY` | Signs results and sends transactions | required |
| `MODELS` | Comma-separated: `id=/path@runtime`; runtime defaults to `vllm`. Demo models: just the id | required |
| `PUBLIC_ENDPOINT` | URL written on-chain, at most 200 bytes | required without `RELAY_URL` |
| `RELAY_URL` | Server that passes requests on to a node without a public address | none |
| `EVIDENCE_URL` | Evidence store | required |
| `GATEWAY_URL` | Gateway for heartbeats and open requests | none |
| `PRICE_INPUT_PER_M`, `PRICE_OUTPUT_PER_M` | Price per million tokens, in base units | required |
| `MINER_STAKE` | Stake in base units | what the registry requires |
| `CAPACITY_GN` | Capacity you advertise; raises the required stake | 0 |
| `MINER_MODE` | `production` or `demo` | `production` |
| `DEMO_CHEAT` | `1`: lists `infer-ref-a`, runs `infer-ref-b`. Demo mode only | off |
| `ACCEPT_SESSIONS` | `all`, `preferred` (only requests naming you) or `off`. Sessions for redeemed units are always accepted | `all` |
| `COSIGN_WAIT_SECONDS` | Wait for the buyer's signature before submitting a session | 60 |
| `CLOSE_MARGIN_SECONDS` | Close an open channel this long before it expires | 7200 |
| `HEARTBEAT_SECONDS`, `GATEWAY_HEARTBEAT_SECONDS` | On-chain and gateway heartbeat interval | 3600, 30 |
| `WITHDRAW_SECONDS` | How often matured earnings are collected | 600 |
| `MAX_CONCURRENT_TURNS`, `MAX_BODY_BYTES` | Limits | 32 with a vLLM model, else 1; 8 MiB |
| `UNKNOWN_REQUESTS_PER_MINUTE` | Requests per IP address whose signature the node does not know yet | 120 |
| `VLLM_OPTIONS`, `VLLM_TOOL_PARSER` | JSON of extra engine arguments; vLLM tool parser name (enables tool calls) | none |
| `HOST`, `PORT`, `DATA_DIR`, `POLL_SECONDS` | Local settings | `0.0.0.0`, 8080, `./data`, 5 |

Demo mode and `DEMO_CHEAT` are refused on mainnet (4663). In demo mode `GET /info` reports `demo: true` and the label "Demo miner — not a
real GPU provider".

## Requests

These parameters are recorded and used: `messages`, `model`, `max_tokens`, `temperature`, `seed`, `tools`, `stream`. Others, such as `top_p` and
`stop`, are ignored because the recorded request has no place for them; the receipt names them in `infer.ignoredParameters`.
`n > 1` and `logprobs` are refused. Tool calls need the vLLM runtime with `VLLM_TOOL_PARSER`.

## Payment

- **Channels.** Every turn must be paid by a signed state before the next one is served. At most one turn is
  unpaid. The node refuses a turn whose worst-case cost exceeds the deposit. It closes before expiry with the last signed state.
- **Sessions.** The node accepts a request on-chain when the model, the fee and the deadline suit it. After accepting it must deliver in time: a missed
  deadline costs part of the stake, at most the fee of that session. This also applies when the buyer never sends the prompt. The node
  therefore hands a session without a prompt back (`releaseByMiner`, full refund, no penalty) three minutes before the deadline, or earlier when the
  deadline is short. It must be running and hold ETH for gas at that moment. Use `ACCEPT_SESSIONS=preferred` or `off` if you do not want that risk.
- **Compute units.** When somebody redeems units of your reservation and posts the matching session, the node accepts that session whatever its fee
  is and whatever `ACCEPT_SESSIONS` says, because the units paid for it. It serves turns until the redeemed compute is used up. Then it submits the result, calls
  `proveDelivery` and repeats the call if it fails. After the challenge window it calls `settleDelivery`. The contract accepts the proof only from
  the miner's own key, so no other service can do this for you: a node that is down for the whole delivery period (24 hours) loses the price of those units. The bond comes back.
  Offer only as much compute per unit as fits into one session, because one session has to deliver a whole redemption.
- The miner's share is held until the challenge window has passed. The node then withdraws it.

## Adding a model

An audit can only pass or fail for a model with a calibrated tolerance.

```
infer-miner calibrate my-model=/models/my-model@vllm --against other-model=/models/other@vllm --out docs/measurements.json
```

`calibrate` loads one model at a time, so both need to fit on the GPU only one after the other. `--options` takes JSON of extra engine arguments, like
`VLLM_OPTIONS`.

Choose `--against` close to what a cheat would use: a smaller model of the same family, or a quantised copy. If honest and other
chunks overlap, there is no useful tolerance. Repeat on each kind of GPU that will serve or audit the model and use the
widest honest error. What counts in the end is the difference between the miner's GPU and the auditor's own hardware:
`miner/gpu-test/check_answers.py` measures that from the answers a GPU test has kept. Then add the entry to `packages/config/src/models.data.ts` and to
`miner/miner-node/src/infer_miner/data/models.json`.
