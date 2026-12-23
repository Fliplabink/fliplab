# indexer

Reads the events of every protocol contract into Postgres (or PGlite), and builds the tables the read API and the keeper use.

- Run: `pnpm --filter @infer/indexer... build && node services/indexer/dist/index.js` (names in `.env.example`). Migrations run at start.
- Test: `pnpm --filter @infer/indexer test`
- After a schema change: `pnpm --filter @infer/indexer db:generate`

Raw events are the source of truth and every other table can be rebuilt from them. Block hashes are kept as checkpoints: after a
reorg, events above the fork are removed and the tables are replayed. Token transfers are not stored: only the first funder of each account
is kept, with its position, and a reorg of transfers alone replays nothing. `CONFIRM_DEPTH` (20 by default, 0 on a local chain) only
marks what the keeper may count for rewards; the API shows newer blocks too. Run one instance per database.

`/health` answers 200 while the first sync makes progress, with `syncing: true` and `ready: false`, and 503 when nothing was stored for a minute.

Miner endpoints come from the chain, so probes go to public addresses over HTTPS only (except on the local chain), with size and time limits.
`EXPLORER_API_URL` (Blockscout) adds the first gas funder of accounts, see `docs/rewards-method.md`.

Tests against real contracts (used by `api` and `marketplace`) need Foundry and a compiled `packages/contracts/out/Deploy.s.sol`,
and skip without them: `forge build script/Deploy.s.sol` in `packages/contracts` makes it. `INFER_FORGE_BUILD` can name another
directory that holds `out` and `cache`.
