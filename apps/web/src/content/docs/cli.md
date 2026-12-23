# Command line

The {{cli}} command manages a wallet, opens channels and starts coding agents that pay a miner as they go.

The package is not published to a registry. Build it from the `packages/cli` folder of the source code.

## Keys and test tokens

```
{{cli}} keys generate --out wallet.json
{{cli}} faucet request <address>
```

`generate` asks for a password and never replaces an existing file. The wallet file holds your private key, encrypted with that password. Keep it out of shared folders and version control. The faucet only exists on test networks and the local demo.

## Look around

```
{{cli}} models
{{cli}} miners
{{cli}} miners --all
```

Both take `--json`. `--all` adds miners that are not active.

## Start a coding agent

```
{{cli}} launch claude --model <model> --budget 50 --max-channel 20 --top-up 5
{{cli}} launch codex --model <model> --budget 50 --max-channel 20 --top-up 5 --miner <address>
```

Arguments for the agent itself go at the end, after `--`.

This starts a small proxy on your machine. It speaks the format that the coding agent expects and pays the miner through a channel, from the wallet you loaded. With `--owner`, that wallet is only a session key and the money comes from the owner's `SpendVault`, inside its limits.

| Flag | Meaning |
|---|---|
| `--model` | Which model to buy |
| `--miner` | Use this miner instead of the best match |
| `--endpoint` | Send requests straight to this miner URL instead of the gateway |
| `--budget` | The most this run may spend |
| `--max-channel` | The most one channel may hold |
| `--top-up` | The first deposit, and the step for each automatic top-up |
| `--owner` | Pay from this address's `SpendVault` |
| `--duration` | How long a channel may stay open, 24 hours by default |
| `--allow-demo` | Let the gateway choose demo miners too |

The limits must nest: top-up ≤ channel ≤ budget. Anything else is refused before a transaction is sent.

Only the started process is affected. Your global settings for these tools stay as they are, and Codex gets its own config folder. Claude Code still reads your own settings, so an `env` or `apiKeyHelper` entry there can send it past the proxy.

> Open-weight models are smaller than the closed models these agents were built around. Expect simpler answers and more retries.

## Channels

```
{{cli}} channel open --miner <address> --model <model> --deposit <amount>
{{cli}} channel topup <id> <amount>
{{cli}} channel close <id>
{{cli}} channel recover
{{cli}} channel list
```

`recover` reads the channel records on your machine and on-chain, then closes what is still open. Use it after a crash or a lost connection.

## Disputes and rewards

```
{{cli}} session dispute <id> --turn 0 --claim WrongModel
{{cli}} rewards claim
```

The claim is one of `WrongModel`, `BadFingerprint`, `BadTranscript` and `EvidenceUnavailable`. The command asks before it puts a bond at risk. `rewards claim` collects everything that is ready.

Commands that sign take `--keystore` and `--password-file`. Add `--help` to any command for its options.
