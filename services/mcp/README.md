# mcp

Read-only MCP server over Streamable HTTP at `POST /mcp` (stateless). Tools: `list_models`, `get_prices`, `get_miner`,
`get_session`, `get_network_stats`, `search_docs`. It reads the `api` service and the documentation files in `DOCS_DIR`
(default: `apps/web/src/content/docs`). It never runs inference and never spends.

Run: `pnpm --filter @infer/mcp build && node services/mcp/dist/index.js`. Test: `pnpm --filter @infer/mcp test`.
