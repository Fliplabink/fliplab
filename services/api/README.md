# api

Read-only HTTP API over the index, with live contract reads for stakes and rewards (cached for 3 seconds). Routes and response
types: `packages/protocol/SPEC.md` section 13 and `packages/protocol/src/api-types.ts`. OpenAPI: `GET /v1/openapi.json`.

- Run: `pnpm --filter @infer/api... build && node services/api/dist/index.js` (names in `.env.example`). The indexer creates the tables.
- Test: `pnpm --filter @infer/api test`. `E2E_DATABASE_URL` runs the end-to-end test on an empty Postgres database.
- Local demo without Postgres: `node services/api/dist/combined.js` runs indexer, api and keeper in one process on one PGlite
  directory, on `INDEXER_PORT`, `API_PORT` and `KEEPER_PORT`. The keeper starts only when `KEEPER_PRIVATE_KEY` is set.

Requests are not logged.
