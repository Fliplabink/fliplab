# Security review

**This is an internal review by automated agents. It is NOT an audit.** No independent person or firm has checked this code. Get an
external audit before the contracts hold more money than you can afford to lose.

## Method

1. Reviewing agents read the code without changing it and wrote a proof for each finding where they could: two for the contracts, others for the services.
2. A different agent checked every finding, changed the code and added a regression test. These tests expect the safe result.
3. The complete suites, invariant tests, a static analyser (Slither) and tests on a fork of the mainnet ran afterwards. The Slither triage is in
   [`packages/contracts/SLITHER.md`](../packages/contracts/SLITHER.md).

The fixes themselves were checked by the same process that made them, not by a third reviewer.

For the contracts, the 23 proof tests of the reviewers succeed against the old code. The 42 regression tests pass against the new code (six of them combine several fixes), as do the invariants and the mainnet fork tests, which use a token
that the launchpad really deployed. A full deployment with that token was rehearsed on a local fork, then confirmed by `Verify.s.sol`.

## Contracts

Scope: `packages/contracts/src` and `script`, the signed messages in `packages/protocol`, and the parts of the miner node, auditor and SDKs that sign or react to them.
Out of scope: the settlement token, the launchpad, the chain itself, and the OpenZeppelin library.

The two reviewers reported 25 findings. Some describe the same defect. None was refuted; three were solved in another way than proposed (see below). M and T are the names used in
`packages/contracts/test/regression/`: M for `Money.t.sol`, T for `Trust.t.sol` and `Verify.t.sol`.

| # | Severity | Finding | Outcome |
|---|---|---|---|
| T1 | Critical | A buyer could post cheap jobs, withhold the prompt and cost the miner 1% of its stake each time | Fixed. The penalty is at most the fee of the job, and a miner can hand a job back in time without penalty (`releaseByMiner`) |
| M1, T2 | High | A miner's accomplice could occupy the only dispute slot of a work until the challenge window was over | Fixed. A buyer replaces a stranger's dispute, a failed audit replaces any dispute without a signed fraud finding, verifiers can rule during a bisection, and a silent challenger no longer means an acquittal. Lost bonds go to the audit pool, not to the miner |
| T3 | High | The appeal wallet could convict any miner alone | Fixed. It can only acquit, or send an acquittal back once for a new ruling |
| M2, T5 | High | A miner could prove a unit delivery with a compute figure the buyer never signed | Fixed. Only a session that the holder posted for that redemption counts, and it pays after the challenge window |
| M3, T4 | High | A holder of compute units could take the service, refuse to sign and collect the miner's bond | Fixed. The miner's record is enough. The bond is lost only for proven fraud |
| T6 | High | One hour offline could cost a miner the payment of a whole channel | Fixed. The period is 24 hours, and a higher signed amount counts until somebody finalizes |
| T7 | High | Two hours of silence led to the loss of the full stake, and late answers were refused | Fixed. A late answer counts until the timeout is recorded, and again during the 48-hour appeal window. Late session results count until the timeout is recorded |
| M4, T8 | High | A contract wallet could make its channel signatures invalid after it was served | Fixed. A channel signer must be a key, and only ECDSA signatures count. A contract wallet can use a session key of `SpendVault` |
| T9 | High | A leaked operator key could not be stopped before its verdicts were carried out | Fixed. `haltVerdicts` works at once, `acquitMany` clears false verdicts, and after a halt every fraud verdict waits another appeal window |
| T10 | High | A dispute about a very long answer could need a transaction too large for the chain | Fixed. The fingerprint bytes are no longer sent. Their hash is in the signed entry and the bytes are in the evidence file |
| T11 | Medium | An old statement that evidence is missing could convict a miner again after an acquittal | Fixed. Every dispute starts a new evidence request |
| T12 | Medium | The miner's close signature did not name the amount | Fixed. `ChannelClose` includes `cumulativeAmount`, and a cooperative close settles at once from any sender |
| T13 | Medium | With three verifiers, two could convict and no appeal could succeed | Fixed. The appeal authority can acquit in this phase too |
| T14 | Medium | Governance could raise the bounty during a dispute and send half of a stake to its own wallet | Fixed. The bounty is set when the dispute opens, is at most 10%, and is not paid for operator verdicts |
| T15 | Medium | The deploy script wrote the address file before the transactions were mined | Fixed. `Verify.s.sol` checks the chain and only then writes the final file |
| M5 | Low | With early clearance, a miner could route its own slashed stake back to itself | Fixed. Channels can no longer be cleared early. Sessions lock their fee as exposure |
| M6 | Low | A verifier with a contract as signing key could not be slashed for contradictory verdicts | Fixed. Signing keys must be keys |
| M7 | Low | Units stayed locked when the holder never came back | Fixed. Anyone can trigger the refund, which always goes to the holder |
| M8 | Low | With no verifier registered, 15% of payments gathered in `AuditPool` with almost no way out | Fixed. The timelock can move at most half of the balance per call, only to `RewardReserve` |
| T16 | Low | A new payment split applied to work already running | Fixed. Work keeps the split it started with |
| T17 | Low | Anyone with a verifier stake could occupy signing keys of others | Fixed. Only approved accounts can register or change a key |

### Decided differently

- **T1, node.** The review proposed to accept a job only after the prompt has arrived. The node still accepts first, because the buyer sends the prompt to the miner that accepted. It hands the job back before the deadline instead.
- **M3, T4.** The review proposed a contest period in front of the quorum. The contract now uses the normal dispute of that session. If nothing is delivered, the miner gets its bond back, because the contract cannot see
  whether the miner refused or the holder never sent the prompt. So the bond does not compensate a holder for a miner that does not show up.
- **M8.** The review proposed to pay later verifiers from this money. Slashed stake arrives in the same pool, and those who rule on a slash must not earn from it.

### Remaining risks we accept for now

- **The operator decides at first.** Until three independent verifiers are active, one key of the operator rules on disputes and audits. Together with the governance wallet it can take the stake of any miner.
  The stake then goes to the refund and the audit pool, not to a wallet they choose, but the miner has lost it. The wallet could also approve verifiers of its own and then collect a bounty of up to 10%.
- **One wallet holds many rights.** `GOV_MULTISIG` and `GUARDIAN` are one wallet with a single key. Whoever steals it can pause new work, halt verdicts and acquit guilty miners at once, and after 48 hours change parameters and the operator key.
  It cannot withdraw balances of users. Move these rights to a real multisig.
- **A halt also protects the guilty.** While verdicts are halted no fraud is punished, and challenge windows keep running. Payments whose window ends without an open dispute can be withdrawn.
- **Channels are not covered by locked stake.** After the first proven fraud of a miner the stake is gone. Other buyers of that miner get back only the 85% that is still held, minus what was already paid out.
- **A buyer that works for the miner can replace a stranger's dispute** on its own purchase with one about a harmless turn. No other buyer loses money. A sampled audit cannot be replaced this way.
- **A miner can accept a job and hand it back.** The buyer gets everything back but has lost time.
- **Compute figures of a channel are the miner's statement.** The buyer signs root, turns and amount only. False figures can be disputed, and reward weights are recomputed by the keeper.
- **Audits are samples.** Most work is never checked. A cheat can go unnoticed.
- **The sampling seed is only as good as the operator** while it alone commits it. It knows the seed during the epoch.
- **Nothing can be repaired in place.** The contracts have no proxies. A defect found after launch means a new deployment, and users have to move.
- **Transaction size.** The limit of the chain for one transaction was not measured. After T10 no call grows with the length of an answer.

## Services

Scope: `services/*`, `miner/miner-node`, `packages/cli`, `packages/sdk-py` parsing, `apps/web/src`. The review reported 17 findings. All were real and are changed in the code. Three of them rest on a
hosting detail that was not tested; see "Not confirmed".

| # | Severity | Finding | Change | Regression test |
|---|---|---|---|---|
| 1 | Critical | Deeply nested JSON ended the miner process | Untrusted JSON is scanned for depth (at most 64) before it is parsed, in the node and the Python SDK. The recursion limit that a dependency raises is put back. The image uses Python 3.12 | `packages/sdk-py/tests/test_untrusted_json.py`, `miner/miner-node/tests/test_abuse.py` |
| 2 | Critical | The same in an evidence file ended the auditor, again after each restart | Such a file is invalid evidence, which is a failed audit. The auditor also counts each check on disk first: after three crashes on one work it gives up on that work, not on the rest | `services/auditor/tests/test_abuse.py` |
| 3 | High | An amount above uint256 in evidence avoided a verdict and stopped all disputes | Out-of-range values are invalid evidence, in Python and TypeScript. One audit or dispute that fails is retried later and does not hold up the others | `services/auditor/tests/test_abuse.py`, `packages/protocol/src/kats.test.ts` |
| 4 | High | A miner that sent `/info` byte by byte stopped the gateway catalogue | A probe has 5 s in total, audit records 10 s, a JSON answer from a miner 60 s after its headers | `services/gateway/test/abuse.test.ts` |
| 5 | High | 16 slow connections blocked all evidence uploads | Permission is checked before a slot is taken. Signed and unsigned uploads have separate slots, with limits per miner and per address. Slow uploads are cut off. Content that is already stored is not read again | `services/evidence/test/slots.test.ts` |
| 6 | High | Strangers could hold the lock of a paying buyer's channel | The signature is checked first. Unknown callers get a small pool and a limit per address. Submitting a session waits for the lock | `miner/miner-node/tests/test_abuse.py` |
| 7 | High | The RPC address with its key appeared in `/health`, errors and logs | Messages carry the error type and HTTP status, never a URL. `/health` names only the failing job | `miner/miner-node/tests/test_abuse.py`, `services/auditor/tests/test_abuse.py` |
| 8 | High | `VOLUME` in two Dockerfiles | Removed | none |
| 9 | Medium | A buyer who never sent a prompt cost the miner stake | The node calls `releaseByMiner` before the deadline | `miner/miner-node/tests/test_abuse.py` |
| 10 | Medium | Miner and auditor could miss events after a lagging RPC node or a reorg | Each scan starts 200 blocks back; handling an event twice changes nothing | `miner/miner-node/tests/test_abuse.py`, `services/auditor/tests/test_abuse.py` |
| 11 | Medium | `api` and `marketplace` believed the whole `X-Forwarded-For` header | `TRUST_PROXY_HOPS` everywhere, as a number of proxies. Services with this setting warn at start when it is 0 outside the local chain | `services/api/test/api.test.ts`, `services/marketplace/test/market.test.ts` |
| 12 | Medium | The indexer stored every token transfer and replayed all of them on a reorg | Only the first funder of each account is kept. A reorg of transfers alone replays nothing. `/health` is 200 with `syncing: true` while the first sync advances | `services/indexer/test/indexer.test.ts` |
| 13 | Medium | An empty `NEUTRAL_FUNDERS` excluded nearly all mainnet work from rewards | On 4663 no epoch is prepared while the list is empty. An alert names a funder that is behind a quarter or more of an epoch's works | `services/keeper/test/health.test.ts` |
| 14 | Medium | The auditor's sample endpoint made RPC calls for anyone | It serves the stored draw, with a limit per address | `services/auditor/tests/test_abuse.py` |
| 15 | Low | A low balance made the keeper unhealthy, so it could not be redeployed | The balance is an alert. Only a keeper that stopped working answers 503 | `services/keeper/test/health.test.ts` |
| 16 | Low | One channel could fill the gateway's key store | At most five keys per channel. Keys are appended to a journal. A registration signature may be valid for a day at most | `services/gateway/test/abuse.test.ts` |
| 17 | Low | A mainnet site without contract addresses built without an error | The build fails, unless `ALLOW_MISSING_DEPLOYMENT=1`. It also fails when the file belongs to another chain | `apps/web/test/deployment.test.ts` |

Also changed: the CLI counts durations and expiries from the time of the chain, the web app reads the history of a private room with the read pass, and `NEXT_PUBLIC_EVIDENCE_URL` is checked at build time.

### Not confirmed, or decided differently

- **Findings 8, 11 and 15** depend on the hosting provider: whether it accepts `VOLUME`, whether its proxy appends to `X-Forwarded-For` or replaces it, and what it does with a 503.
  They were changed in the code and not reproduced on a provider. Whoever hosts the services has to check `TRUST_PROXY_HOPS` there.
- **Finding 12, "undo only the affected blocks".** Not done. A reorg that removes a protocol event still replays all protocol events in one transaction. A test run replayed 7,502 events in about 2 s
  with the embedded database on a shared 4-core machine. A Postgres server over a network needs a round trip per statement and will be slower; this was not measured.
- **Finding 3, "bound the seed".** The seed is hashed as part of the request text and has no fixed width, so there is no range to enforce. Any value that cannot be encoded is invalid evidence.

### Remaining risks

- A miner can still answer slowly within the limits above. The gateway then lists it as unreachable.
- Many addresses together can use up the four slots for uploads without a signature. Miners are not affected, but a stranger who wants to restore a lost file has to wait.
- The gateway holds at most 100,000 keys. Someone who opens 20,000 channels can fill it for 30 days. Paying does not need a key.
- With `NEUTRAL_FUNDERS` set but incomplete, an epoch is still posted. The alert comes with it, and the root can be cancelled before it can be claimed.
- A session is handed back only while the node runs and has ETH. Otherwise the miner pays the liveness penalty, at most the fee.
- The marketplace operator can read private rooms; messages are signed, not encrypted.
