# Security

**No outside party has audited this code.** The internal review is in [`docs/security-review.md`](docs/security-review.md), the rights and risks that
remain are in [`docs/security-model.md`](docs/security-model.md).

## Report a weakness

Use **Report a vulnerability** in the Security tab of this repository. It opens a private report. Please do not open a public issue, and do not try the weakness on contracts that hold
other people's money: `pnpm demo` starts everything on a local chain.

Say what an attacker gains, which commit you looked at, and how to reproduce it. There is no bug bounty. Only the newest commit on `main` gets fixes.

## In scope

- `packages/contracts`: loss or freezing of funds, unfair slashing, rights that a role should not have
- `packages/protocol`, the SDKs and `miner/miner-node`: signatures that can be replayed or mean something else than shown, proofs that accept another model
- `chain`: forged or repeated bridge transfers, coins made outside the schedule, stopping the chain
- `services` and `apps/web`: leaked keys, wrong payment data, a transaction that differs from what the page says

Known and documented, so not a finding: the operator rules on disputes until three verifiers are active, one wallet holds the governance role, 8-bit versions of a model are rarely
detected ([`docs/proofs.md`](docs/proofs.md)).

## If you get a message from us

Nobody from this project asks for your private key or recovery phrase. Contract addresses count only when they are on [www.fliplab.ink](https://www.fliplab.ink) and in this repository.
