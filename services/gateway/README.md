# gateway

Catalogue, matcher and OpenAI / Anthropic compatible proxy. It holds no user keys and no funds: payment is always the
buyer's signed channel state. Prompts are never logged or stored.

- Run: `pnpm --filter @infer/gateway build && node services/gateway/dist/index.js` (environment names in `.env.example`)
- Test: `pnpm --filter @infer/gateway test`

## HTTP (extends `packages/protocol/SPEC.md` section 13)

| Route | Notes |
|---|---|
| `GET /v1/models`, `GET /v1/models/:id` | OpenAI list with an `infer` object per model; Anthropic shape when `anthropic-version` is sent |
| `POST /v1/chat/completions` | `toWire(body)` reaches the miner (non-integer numbers become decimal strings, nothing else changes). `bodyHash = canonicalHash(toWire(body))` |
| `POST /v1/messages` | Translated with `@infer/gateway/translate`. `bodyHash` covers `anthropicToOpenAI(body)`, not the Anthropic body |
| `POST /v1/messages/count_tokens` | `{input_tokens, estimate: true, method}`. An estimate from text length, not a tokenizer count |
| `POST /v1/match` | `{model?, modelHash?, inputTokens?, outputTokens?, maxPriceInPerM?, maxPriceOutPerM?, maxLatencyMs?, tier?, allowDemo?, exclude?, limit?}` -> `{miner, candidates}` |
| `GET /v1/miners` | Miners read from chain plus measured `/info` latency |
| `GET /v1/requests/open?miner=0x..` | Open session requests this miner may accept |
| `POST /v1/sessions` | Calldata only: `{requestCommitment, sessionRequest, calls: [{to, data, value, description}], relay}` |
| `POST /v1/keys` | `{request: {purpose: "gateway-key", channelId}, auth: {nonce, expiresAt, signature}}`; `auth` is a `RequestAuth` over `request`, signed by the channel signer and valid for at most a day. Returns `{key, channelId, expiresAt}` once. A channel has at most five keys; a new one replaces the oldest |
| `POST /v1/heartbeat` | `{miner, load, sentAt, signature}`; EIP-712 `Heartbeat(address miner,uint256 load,uint64 sentAt)` in the `infer/gateway/v1` domain (verifyingContract SpendVault), signed by the miner, at most 120 s old |
| `/channels/:id/{turns,state,close}`, `/sessions/:id/{turns,cosign}` | Same paths on the miner that owns the work |

Paid calls carry `x-infer-channel`, `x-infer-auth`, optional `x-infer-state` (base64 JSON). `x-infer-channel` may be a
session id. `x-infer-miner` must match the miner the channel was opened with, because only that miner can be paid from it.

### Failover
A signature binds one channel and a channel binds one miner, so the gateway cannot move a signed request by itself. With
`x-infer-allow-failover: 1` the buyer may add `x-infer-failover`: base64 JSON array (up to 3) of `{channel, auth, state?}`
signed for other channels. They are tried in order only if the connection to the first miner could not be made and no turn
has run on that channel. Without alternates the error lists other miners that serve the model.

### Anthropic translation
Deterministic and free of imports. Non-integer numbers become decimal strings because canonical JSON holds integers only.
Images, server-side tools and other input with no OpenAI text equivalent are refused, not dropped. `metadata`,
`cache_control`, `top_k` and `thinking` settings have no effect and are left out; previous thinking blocks are removed.

### Miner endpoints
HTTPS only (HTTP and loopback only on chain 31337). DNS is resolved once, every address must be public, the connection is
pinned to the checked address, and redirects are refused. A `/info` probe may take 5 s in total and a JSON answer 60 s after its headers.

### Relay
Not offered. `SessionEscrow.postRequest` requires the agent to be the sender, so a relayed transaction could not act for
the buyer. `GATEWAY_SIGNER_KEY` is accepted by the environment check but unused.
