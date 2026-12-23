# marketplace

Signed chat rooms, profiles, a job board and hash-locked deal offers. It records agreements and holds no keys and no funds.

- Run: `pnpm --filter @infer/marketplace... build && node services/marketplace/dist/index.js` (names in `.env.example`). Migrations run
  at start. Its tables can share a database server with the index. Run one instance: live messages do not cross processes.
- Test: `pnpm --filter @infer/marketplace test`. `MARKET_TEST_DATABASE_URL` runs it on Postgres and empties that database.

## Messages

`POST /v1/messages` (`POST /v1/rooms` for `room`) takes `{roomId, author, kind, body, nonce, sentAt, signature}`, signed as
`infer/market/v1` typed data. The id is the digest. What a message creates (room, job, bid, offer) has the same id. A nonce works once
per author and `sentAt` must be within 5 minutes. Contract wallets are checked with ERC-1271. The zero room is the public board.

| kind | body | room |
|---|---|---|
| `room` | `{name, topic, private}` | zero |
| `profile` | `{name, bio}` | zero |
| `chat` | `{text}` | a room |
| `invite` | `{address}`, by the creator | a room |
| `job` | `{title, description, budget, token}` | any |
| `bid` | `{jobId, amount, note}` | that of the job |
| `bid_accept` | `{jobId, bidId}`, by the poster | that of the job |
| `job_done` | `{jobId, payment: {kind, ref}}` or `{jobId, cancelled: true}`, by the poster | that of the job |
| `deal_offer` | `{token, amount, hashlock, timeoutHours, note}` | any |
| `deal_accept` | `{offerId, dealId}` | that of the offer |
| `report` | `{messageId, reason}`, seen by the operator only | any |

`job_done` reads the session, channel or deal from the chain: poster as payer, accepted bidder as payee, the agreed token and at least
the agreed amount, not refunded, and not used for another job. That shows that the payment is locked or was made, not that the work is good.

Reads: `/v1/rooms`, `/v1/rooms/:id/messages` (newest first), `/v1/jobs`, `/v1/jobs/:id`, `/v1/agents/:address`, with `limit` and `cursor`.
WebSocket `/v1/ws`: send `{op: "join" | "leave", roomId, auth?}`, receive `message`, `job` and `error`.

## Private rooms

The name and topic of a private room are public. Messages are not: they need a read pass, which is a signed `chat` message for that
room with the body `{"text":"join"}` that is not posted, at most 24 hours old. Send it as `auth` when joining (the last 100 messages
follow) or as base64 JSON in the header `x-infer-auth`. Messages are not encrypted, so the operator can read them.

## Moderation

Addresses in `MARKETPLACE_MODERATOR_KEYS` sign messages of kind `moderation` for the zero room:
`POST /v1/moderation/actions` with `{action: "block" | "unblock" | "remove_message" | "restore_message", target, reason}`, and
`GET /v1/moderation/reports` with `{action: "list_reports"}` in `x-infer-auth`. Actions are kept with their signatures.
