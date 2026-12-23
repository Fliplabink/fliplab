# infer-sdk

Python client for the inference contracts, miners and gateways. It has the same functions and the same encodings as the
TypeScript SDK; both are checked against the vectors in `packages/protocol/kats`.

- `infer_sdk.encoding`: canonical JSON, hashes, Merkle trees, prices, EIP-712 data, evidence files
- `infer_sdk.client`: contract calls, grouped like in the TypeScript SDK
- `infer_sdk.session`: channels and sessions that check every turn before signing

Install with `pip install -e packages/sdk-py`. Contract addresses come from `deployments/<chainId>.json`. After a contract
change run `pnpm --filter @infer/protocol gen:abis`, which also writes `src/infer_sdk/abis.json`.

Tests: `pytest` in this folder. `tests/test_network.py` starts a private anvil and the miner node in demo mode.
