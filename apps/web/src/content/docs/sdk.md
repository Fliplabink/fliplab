# SDKs

TypeScript and Python libraries for sessions, channels, proofs and deals. Both are checked against the same test vectors as the contracts.

They are not published to npm or PyPI. Use them from the `packages/sdk` and `packages/sdk-py` folders of the source code.

## What both share

- Hashes, Merkle trees and EIP-712 signing that match the contracts byte for byte
- Recomputing a session's transcript root from its evidence, so you can check a record yourself
- Payment states for channels
- Hash locks for deals

## TypeScript

`InferClient` groups the on-chain actions: registry, sessions, channels, disputes, staking, rewards, spending limits, deals and units. Every write is simulated before it is sent.

`ChannelSession` runs paid turns. After each answer it recomputes the hashes, the root, the cost and the next payment, and signs only if they match what the miner sent. `SessionFlow` does the same for a single request with a fixed fee.

## Python

`infer_sdk` offers the same actions for scripts and services, and the miner node is built on it.

## Check a session yourself

1. Read the record: transcript root, fingerprint commitment and evidence hash. The [explorer](/explorer) and `ProofRegistry` both have it.
2. Download the evidence by its hash from the evidence service.
3. Hash the bytes with SHA-256 and compare.
4. Rebuild every transcript leaf and the root, and compare.

If all of it matches, you have the exact text and fingerprints that the miner committed to. It does not yet tell you that the right model produced them. For that, someone has to run the model and compare the fingerprints. See [Verification](/docs/verification).

## Keys

Both SDKs sign with a key that stays on your machine. Use a delegate key from `SpendVault` for software that runs unattended, and set its limits first.

## Without an SDK

The [read API](/status) is plain JSON over HTTP and describes itself at `/v1/openapi.json`. Lists take `limit` (up to 100) and `cursor`. Amounts are strings in the smallest unit, and times are Unix seconds.
