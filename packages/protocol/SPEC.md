# Protocol specification (normative, frozen)

Protocol tags (`infer/...`) are constants. They do not change if the product is renamed.
Solidity: `packages/contracts/src/interfaces`. TypeScript: `packages/protocol`. Python: `packages/protocol/ref`.
Known-answer tests in `packages/protocol/kats/*.json` lock all of them together.

## 1. Hashing
- Evidence content id: `sha256(bytes)`. Everything else: `keccak256`.
- `workId` (bytes32): `keccak256(abi.encode(block.chainid, contractAddress, agent, nonce))`; it is the sessionId or channelId.
- Hashlock: `sha256(preimage)` over the 32 raw preimage bytes.

## 2. Merkle trees
- Tree leaf node = `keccak256(bytes.concat(keccak256(x)))`, where `x` is the abi-encoded preimage (so `H(leaf)`, `leaf = keccak256(x)`).
- Pairs are sorted before hashing: `parent = keccak256(min(a,b) || max(a,b))`.
- Leaves keep their index order (NOT sorted). An odd last node is promoted unchanged to the next level.
- Empty tree root = `0x00..00`. A one-leaf tree's root is its leaf node. Compatible with OpenZeppelin `MerkleProof.verify`.

## 3. Transcript
- `leaf = keccak256(abi.encode(bytes32 sessionId, uint256 turnIndex, bytes32 keccak256(requestBytes), bytes32 keccak256(responseBytes), bytes32 fingerprintHash, uint256 inputTokens, uint256 outputTokens, uint256 cumulativeAmount, address miner, address agent))`
- `requestBytes` / `responseBytes` are the canonical JSON (section 6) of the turn's request messages and response object.
- `turnIndex` starts at 0. `cumulativeAmount` is the total owed after the turn. For sessions paid by a flat fee it is the fee.
- `transcriptRoot` = tree over `leaf_0..leaf_n-1`, tree leaf node = `keccak256(leaf)`.
- `fingerprintHash = keccak256(fingerprintBytes)` of the turn (concatenation of the turn's 258-byte chunk proofs).
- `fingerprintCommitment` = tree over the turns' `fingerprintHash` values, tree leaf node = `keccak256(fingerprintHash)`.
- Bisection midpoint commitment for `mid` = transcript root of the first `mid` leaves.

## 4. EIP-712
Domain always `{name, version: "1", chainId, verifyingContract}`.

| Domain name | verifyingContract | Primary type |
|---|---|---|
| `infer/session/v1` | SessionEscrow | `SessionResult(bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed)` signed by agent (or its signer) and miner |
| `infer/channel/v1` | ComputeChannel | `ChannelState(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount)` signed by the channel signer |
| `infer/channel/v1` | ComputeChannel | `ChannelClose(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash)` signed by the miner; nonce and amount are those of the `ChannelState` it closes, `resultHash = keccak256(abi.encode(WorkResult))` |
| `infer/dispute/v1` | DisputeManager | `Verdict(bytes32 disputeId,bytes32 workId,uint32 turnIndex,uint8 verdict,uint8 round,bytes32 evidenceHash,bytes32 reasonHash)` |
| `infer/dispute/v1` | DisputeManager | `TranscriptLeaf(bytes32 leaf)` signed by the miner |
| `infer/evidence/v1` | EvidenceStore | `Unavailable(bytes32 workId,uint64 deadline)` |
| `infer/units/v1` | ComputeUnits | `Delivery(bytes32 redemptionId)` signed by the holder |
| `infer/gateway/v1` | SpendVault | `RequestAuth(bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt)` signed by the channel signer |
| `infer/evidence-upload/v1` | EvidenceStore | `Upload(bytes32 contentHash,bytes32 workId,uint64 expiresAt)` signed by the miner |
| `infer/market/v1` | HashlockEscrow | `Message(bytes32 roomId,address author,string kind,bytes32 bodyHash,uint256 nonce,uint64 sentAt)`; bodyHash = keccak256(canonical JSON of the body) |

Verifiers accept ERC-1271 contract signatures as well as EOA signatures. Two exceptions need ECDSA recovery, because a contract can change its answer later:
- `ChannelState`. The channel signer must be a key: no code, or only an EIP-7702 delegation. A contract wallet pays through a `SpendVault` session key.
- `Verdict` and `Unavailable`, signed with verifier signing keys. Signing keys must be keys too, so that every signer that counted can be slashed for contradicting itself.

`round` in `Verdict`: 0 ruling, 1 appeal by the verifiers, 2 sampled audit, 3 early clearance (sessions only). For 2 and 3 `disputeId = keccak256(abi.encode("audit", workId, turnIndex))`.

## 5. Model hash
`modelHash = sha256(manifest)`, manifest = UTF-8 lines `"<sha256 hex of file>  <relative path>\n"` sorted by path, over all weight and tokenizer files.

## 6. Canonical JSON
UTF-8, object keys sorted by code point, no whitespace, `JSON.stringify` string escaping, integers only (no floats; decimals are strings). Undefined keys are omitted.

## 7. Turn canonical objects
- Request: `{"messages":[{"content":string,"role":string}...],"model":modelId,"max_tokens":int,"seed":int,"temperature":string,"tools":string|omitted}` (`tools` = canonical JSON text of the tool array).
- Response: `{"content":string,"finish_reason":string,"tokens":[int...],"tool_calls":string|omitted}`; `tokens` are output token ids.

## 8. Evidence bundle (the bytes whose sha256 is evidenceHash)
Canonical JSON:
`{"v":"infer/evidence/v1","workId":hex,"modelHash":hex,"modelId":string,"miner":address,"agent":address,"turns":[{"turnIndex":int,"request":<section 7>,"response":<section 7>,"promptTokens":[int...],"fingerprints":base64,"inputTokens":int,"outputTokens":int,"cumulativeAmount":decimal string}...]}`.
Addresses are lower-case hex. Anyone can recompute every leaf and the root from it.

## 9. Fingerprints
TOPLOC-style: per 32 generated tokens, 258 bytes = fixed-size chunk; the exact byte layout and checker rules are in `docs/proofs.md`.
Turn fingerprint bytes = concatenated 258-byte chunks; the last chunk may cover fewer than 32 tokens.

## 10. Reward leaves
`leaf = keccak256(abi.encode(uint256 epoch, address account, uint256 amount))`; tree leaf node = `keccak256(leaf)`. One leaf per account per epoch, ordered by account address ascending.

## 11. Compute accounting
`flops = 2 * parameters * (inputTokens + outputTokens)`, method id `2pt/v1`.

## 12. Prices
`turnCost = ceil((inputTokens*priceInPerM + outputTokens*priceOutPerM) / 1e6)`.

## 13. HTTP surfaces between components
Amounts are decimal strings in base units, hashes/addresses 0x-hex, times are unix seconds. Errors: `{"error":{"code":string,"message":string}}`. Every service has `GET /health` -> `{"ok":true,"service":string,"version":string}`.

### miner-node (public endpoint)
- `GET /info` -> `{miner, demo:boolean, demoLabel?:string, models:[{modelId,modelHash,priceInPerM,priceOutPerM,contextLength,toolCalls}], tier}`
- `POST /channels/:channelId/turns` body `{request:<OpenAI chat request>, auth:{nonce,expiresAt,signature}, state?:{state:ChannelState,signature}}` -> OpenAI chat completion JSON plus `infer:{turn:{TranscriptEntry fields}, fingerprints:base64, transcriptRoot, nextState:ChannelState, resultPreview:WorkResult}`. With `request.stream=true`: SSE, OpenAI chunks, then a final `event: infer` whose data is that `infer` object, then `data: [DONE]`.
  `auth` signs RequestAuth with `bodyHash = keccak256(canonical JSON of request)`. `state` is the agent-signed state covering all PREVIOUS turns; the miner refuses (402, code `payment_required`, with `infer.nextState`) if previous turns are not covered or if deposit < worst-case cost of the new turn.
- `POST /channels/:channelId/state` body `{state,signature}` -> 204. The buyer signs `nextState` right after receiving a turn.
- `POST /channels/:channelId/close` body `{state,signature}` -> `{state, result, agentSig, minerSig}` cooperative close material; miner has uploaded evidence first. Either side submits it and it settles at once. The miner signs one close per channel and serves no turn after it.
- `POST /sessions/:sessionId/turns` body `{request, auth}` (auth.channelId=sessionId; signer = session signer) -> same response shape as a channel turn; `sha256`-free: `keccak256(canonical JSON of request)` must equal the on-chain `requestCommitment` for turn 0. Only one turn unless the fee covers more.
- `POST /sessions/:sessionId/cosign` body `{result, agentSig}` -> `{txHash}`; miner submits. If nobody co-signs within 60 s of the turn, the miner submits without agentSig. If no turn arrives, the miner hands the session back with `releaseByMiner` before its deadline.

### gateway
- `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/messages`, `POST /v1/sessions`, `GET /v1/requests/open?miner=0x..`, `POST /v1/match`, `GET /v1/miners`, `POST /v1/heartbeat`.
- Paid completions carry headers `x-infer-channel`, `x-infer-auth` (base64 JSON `{nonce,expiresAt,signature}`), optional `x-infer-state` (base64 JSON `{state,signature}`). `x-infer-miner` picks a miner; `x-infer-allow-failover: 1` allows another one before any turn has run.
- The gateway holds no user keys and no funds. An API key maps to a registered (channelId, signer) pair only for rate limiting and routing; payment is always the signed state.
- `/channels/*` and `/sessions/*` on the gateway proxy the same paths to the miner that owns the work (SSRF-guarded).

### evidence
- `PUT /evidence/:sha256hex` raw bytes, headers `x-infer-work`, `x-infer-expires`, `x-infer-signature` (Upload typed data; miner must be the signer and an on-chain registered miner). 409 on hash mismatch is `hash_mismatch` (400). Anyone may re-upload matching content for a hash already committed on-chain (no signature needed).
- `GET /evidence/:sha256hex` -> bytes. `HEAD` for availability.

### api (REST, read-only; all lists take `limit` (<=100) and `cursor`, return `{items, nextCursor}`)
`/v1/stats`, `/v1/miners`, `/v1/miners/:address`, `/v1/models`, `/v1/sessions`, `/v1/sessions/:id` (id may be a channel id), `/v1/channels`, `/v1/channels/:id`, `/v1/disputes`, `/v1/disputes/:id`, `/v1/audits`, `/v1/slashes`, `/v1/verifiers`, `/v1/stakes/:address`, `/v1/rewards`, `/v1/rewards/:epoch`, `/v1/rewards/claims/:address`, `/v1/units`, `/v1/units/holdings/:address`, `/v1/deals`, `/v1/events`, `/v1/accounts/:address`, `/v1/status`, `/v1/openapi.json`. Response types are exported from `packages/protocol/src/api-types.ts`; services and web import them.
