# relay

A library, not a service of its own. `createRelay` from `relay.mjs` is given to `createFront` in `scripts/server/front.mjs`, the web server in front of the other services.

## Miners without a public address

A rented machine usually has no `https` address. So a miner may open one WebSocket connection to `/m/connect` (`RELAY_URL` of the miner node), and customers reach it at `/m/<its address>/…`.

- To log in, the miner signs a text with a random number, this server's name and the chain. `allowed(address)` decides whether it may connect, usually by asking `MinerRegistry`. This is looked at again every ten minutes.
- Only the public routes of a miner are passed on, and only JSON and event streams come back. No pages, redirects or cookies can appear under this server's name.
- The server can read the requests. It cannot change them unnoticed, because buyers and miners sign them.
- Limits: 8 MiB for a request, 64 MiB for all that are arriving, 128 requests at once for each miner and each client, 1,200 a minute for a client. The gateway counts as one client.
- A new connection of the same miner takes over, and the old one finishes its work. A restart of this server breaks answers that are being written. The miners come back within seconds.

The [one-file miner](../../docs/one-file-miner.md) also reads `relayedMiners` (connected miners) and `tokenUsd` (the token's price) from the front's `/health`.

Test: `pnpm --filter @infer/relay test`. The other half is tested in `miner/miner-node/tests/test_relay.py`.
