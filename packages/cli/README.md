# Command line tool

`infer` runs coding agents on open models and pays the miner for each turn through a payment channel.

```
infer keys generate --out wallet.json        # encrypted file, never replaced
infer faucet request <address>               # test networks only
infer models | infer miners
infer launch claude --model <id> --budget 20 --max-channel 10 --top-up 2 -- <arguments for claude>
infer launch codex  --model <id> --budget 20 --max-channel 10 --top-up 2 --miner 0x.. --endpoint https://..
infer channel open | topup | close | recover | list
infer session dispute <id> --turn 0 --claim WrongModel
infer rewards claim
```

Settings come from the environment; `.env.example` lists the names. `CHAIN_ID` is needed for every command that uses the
chain. Contract addresses come from `DEPLOYMENTS_JSON` (a path or JSON text) or from `deployments/<chainId>.json` in this
folder or a parent folder. Local files live in `INFER_HOME` (default `~/.infer`).

How `launch` works:

- A proxy on 127.0.0.1 answers `/v1/messages`, `/v1/chat/completions` and `/v1/responses`. It needs a random token that only the started program gets.
- Limits nest: `--top-up` <= `--max-channel` <= `--budget`. A deposit counts fully against the budget until its channel is settled. Long answers are shortened when the money left does not cover them.
- Every answer is checked before it is signed for. Tool calls reach the agent only after that check. When the figures are wrong, nothing is signed and the run stops.
- With `--owner`, the money comes from that address's SpendVault and the local key is only a session key with limits.
- On exit the channel is closed together with the miner. If that fails, run `infer channel recover`.
- Only the environment of the started program changes. Codex gets a temporary `CODEX_HOME`. Nothing in `~/.claude` or `~/.codex` is read or written by this tool. Claude Code still loads its own settings, so an `env` or `apiKeyHelper` entry there can override the proxy address.

Open-weight models are smaller than the top closed models, so answers may be simpler. The proxy passes text and tool calls;
it refuses images and leaves out tools the provider would run itself, such as web search. A coding agent needs a model with
tool calls and a large context; the two small demo models have neither. The miner can read everything the agent sends.

Tests: `pnpm test` (needs `anvil`, `forge` and `cast` on the PATH). The test with the real miner node and gateway also needs a
Python with the node's packages; name it in `INFER_TEST_PYTHON`, otherwise that test is skipped.
