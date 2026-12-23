# demo

`pnpm demo` starts the whole system on this computer: a new local chain (anvil, chain id 31337) with every contract, gateway,
evidence store, indexer, API and keeper (one process on PGlite), auditor, marketplace, MCP server, faucet, two demo miners and
the web app on http://127.0.0.1:3000. Ctrl+C stops all of it and nothing else.

Needs Node 22, pnpm, Foundry (`anvil`, `forge`) and Python 3.11 or newer. Run `pnpm install` first. The first run compiles the
contracts and makes a Python environment, which takes several minutes.

| Option | Meaning |
|---|---|
| `--l1` | on our own chain with four validators, a stand-in for Robinhood Chain and the bridge. Also needs Go. Its clock cannot be moved, so browser tests that wait for days skip themselves |
| `--no-web` | everything except the web app |
| `--fresh` | also throw away the cached build of the packages and the web app, and the Python environment |
| `--port name=number` | another port, can be repeated. Names and defaults: `packages/config/src/ports.ts` |
| `DEMO_PORT_WEB`, `DEMO_PORT_MINER_A`, ... | the same as environment variables |
| `INFER_PYTHON` | a Python that already has the dependencies of the miner and the auditor; no environment is made |

Every run starts a new chain with empty services. Built files are reused when their sources have not changed; the web app holds
the contract addresses and is built again for each new chain.

- **Miners.** Both run tiny CPU models from this repository and are labelled "Demo miner — not a real GPU provider". The second
  one runs with `DEMO_CHEAT=1`: it answers with another model than the one it lists. The auditor checks every recorded turn here
  (`AUDIT_RATE_BPS=10000`) and opens a dispute.
- **Files.** `demo/.state/env.json` (addresses, URLs and local test keys, read by the browser tests), `demo/.state/logs`
  (one file per process, and `all.log`), `demo/.state/data`. All of it is ignored by git.
- **Keys** come from anvil's public test phrase. Never send anything of value to them.

`pnpm demo:chain` starts only the four validators and the bridge. With `--check` it tests them and stops, see [`chain/README.md`](../chain/README.md).

Browser tests: `pnpm e2e` while the demo runs. They move the chain's clock forward and get the cheating miner banned, so start
the demo again before the next complete run.
