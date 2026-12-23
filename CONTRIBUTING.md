# Contributing

Open an issue before a large change. Small fixes can go straight to a pull request.

## Set up

Node 22, pnpm 10.28, Foundry 1.7.1, Python 3.11 or newer, and Go 1.26 for `chain` (older versions download it by themselves). Then `pnpm install` and `pnpm demo`.

## Before you send a change

Run what your change touches. CI runs all of it.

```
pnpm build && pnpm typecheck && pnpm test
(cd packages/contracts && forge test --no-match-path "test/fork/*")
(cd chain && go vet ./... && go test ./...)
(cd miner/miner-node && python -m pytest)          # also in services/auditor and packages/sdk-py
node scripts/checks/run-all.mjs
```

- A fixed defect gets a test that fails without the fix.
- A change to a hash, signature or proof format starts in [`packages/protocol/SPEC.md`](packages/protocol/SPEC.md) and its test vectors, then goes into every language.
- A change to a contract needs the reason in the pull request, and `forge test` with the invariants.

## Rules

- No secrets in the repository. `.env.example` files hold names only.
- No invented numbers. A figure is read from the chain, comes from the index, has a source, or was measured into `docs/measurements.json`.
- No claims the code cannot support. `scripts/checks/run-all.mjs` rejects a list of words.
- The product name and ticker come from `apps/web/src/config/brand.ts`, so code elsewhere does not spell them out.

## How changes reach `main`

Development happens in a private repository, and a release bot publishes reviewed copies here. See [`docs/open-source-scope.md`](docs/open-source-scope.md).
An accepted pull request is taken over there and comes back with the next release, with your name in the commit message if you want that.

By sending a change you agree that it is published under the licence of the folder it touches: Apache-2.0 for `chain`, MIT for everything else.
Weaknesses belong in a private report, see [SECURITY.md](SECURITY.md).
