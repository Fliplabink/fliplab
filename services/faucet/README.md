# faucet

Sends test tokens on the local demo chain (31337) or the testnet (46630). Refuses to start on any other chain, including
when the RPC reports a different chain id from `CHAIN_ID`. One grant per address and per IP in each cooldown period.

- `POST /v1/faucet` body `{"address":"0x.."}` -> `{txHash, status, amount, token, chainId, nextAvailableAt}`; 429 `cooldown` carries `retryAt`
- `GET /v1/faucet` -> `{chainId, token, amount, cooldown}`; `GET /health`
- Run: `pnpm --filter @infer/faucet build && node services/faucet/dist/index.js`; test: `pnpm --filter @infer/faucet test`

State (address and salted IP hashes with timestamps) is kept in `FAUCET_STATE_DIR`.
