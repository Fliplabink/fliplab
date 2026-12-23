# Deployment and configuration

[Back to the README](../README.md)

For a first look, use `pnpm demo`. It needs no settings. This page is for people who host the system themselves.

## Order

1. **Contracts.** Build the parameters, then deploy and verify as described in [`packages/contracts/README.md`](../packages/contracts/README.md). `Verify.s.sol` writes `deployments/<chainId>.json`.
   On chain 4663 the script asks for `CONFIRM_MAINNET=yes` and an existing token. Repeat everything on a local fork first.
2. **Services**, in this order: `evidence`, `indexer`, `api`, `gateway`, `marketplace`, `mcp`, `auditor`, `keeper`, and `faucet` on test networks only.
3. **Web app.** It reads `deployments/<chainId>.json` while it is built, so build it again after each deployment.
4. **Miners**: [`miners.md`](miners.md).

## Services

Each folder has a `Dockerfile` and an `.env.example` with every name. Build images from the root of the repository, for example `docker build -f services/gateway/Dockerfile .`

| Service | Port in the demo | Needs | Keeps |
|---|---|---|---|
| `gateway` | 4001 | RPC, `API_URL` | API keys, `GATEWAY_STATE_DIR` |
| `api` | 4002 | The indexer's database, RPC | nothing |
| `evidence` | 4003 | RPC | Evidence, in `EVIDENCE_DIR` or an S3-compatible bucket |
| `marketplace` | 4004 | Its own tables, RPC | Messages |
| `mcp` | 4005 | `API_URL`, documents | nothing |
| `faucet` | 4006 | `FAUCET_KEY`. Test networks only | Who was served |
| `keeper` | 4007 | The indexer's database, `KEEPER_PRIVATE_KEY` | nothing |
| `auditor` | 4008 | RPC, `EVIDENCE_URL`, `AUDITOR_KEY`, models | Its records, `DATA_DIR` |
| `indexer` | 4009 | A database, RPC | The index. It can be rebuilt from the chain |

Settings that most services share:

| Name | Meaning |
|---|---|
| `CHAIN_ID` | 31337 local, 4663 Robinhood Chain. All numbers: `packages/config/src/chains.ts` |
| `RPC_URL`, `RPC_FALLBACK_URL` | Two different providers are better than one |
| `DEPLOYMENTS_JSON` | A path to the deployment file, or its text |
| `DATABASE_URL` | `postgres://…`, or `pglite:///absolute/folder` for one process |
| `CORS_ORIGIN` | The web app's address |
| `TRUST_PROXY_HOPS` | How many proxies stand in front. Wrong values break the limits per address: too low and all visitors count as one, too high and visitors can choose their address |
| `RATE_LIMIT_PER_MIN` | Requests per address |

## An example

A gateway on a local chain, with values instead of names:

```
CHAIN_ID=31337
RPC_URL=http://127.0.0.1:8545
DEPLOYMENTS_JSON=./deployments/31337.json
HOST=127.0.0.1
PORT=4001
API_URL=http://127.0.0.1:4002
CORS_ORIGIN=http://127.0.0.1:3000
TRUST_PROXY_HOPS=0
```

## Keys

- Four separate keys: deployer, operator verifier, reward signer, keeper. The keeper's key pays gas only.
- Give each service only its own key, through the secret store of your host. Never put one in a file of this repository.
- The deployer has no rights once the script has finished. `Verify.s.sol` checks that.
- Use a multisig for `GOV_MULTISIG` and `GUARDIAN`.

## Running

Run one instance each of `indexer`, `keeper`, `marketplace` and `auditor`. Every service answers `GET /health`. Watch the keeper's `alerts` too: they do not turn it unhealthy.
