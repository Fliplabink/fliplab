# keeper

Sends the transactions anyone may send when they are due: session timeouts and finalisation, channel closing and expiry, exposure
release, dispute timeouts and verdict execution, reward release. Compute-unit reservations are settled only when the keeper's key is
the miner's, because the contract allows nobody else. For the same reason the keeper cannot prove a unit delivery. The miner node does
that, and the keeper refunds a redemption only after its deadline has passed without a proof. Each call is simulated first, and a
failing one waits longer each time without holding up the rest.

It also computes the reward root of each finished epoch (`docs/rewards-method.md`) and serves the file at `/epochs/:epoch`. With
`REWARD_SIGNER_KEY` it posts the root; without it the file is marked `unsigned` in the header `x-infer-epoch-status`.

- Run: `pnpm --filter @infer/keeper... build && node services/keeper/dist/index.js` (names in `.env.example`). Needs a synced index.
- Test: `pnpm --filter @infer/keeper test`

The keeper key only pays gas. Run one instance.

With `RELEASE_WHEN_EMPTY=0` it sends no daily `release` while the reward reserve is empty. The schedule then saves up what it
could not pay. So call `RewardReserve.release()` once, by hand, right before the reserve gets its first tokens; the backlog is then dropped.

`/health` answers 503 only when the keeper has stopped working. Anything a restart cannot fix is in `alerts`, with status 200, so watch that list too:

- `low_balance:<role>`: the balance is below `MIN_BALANCE_WEI`.
- `neutral_funders_missing`: on mainnet no epoch is prepared while `NEUTRAL_FUNDERS` is empty. Every other task goes on.
- `neutral_funder_candidate:<address>`: this address was the first token funder on both sides of at least a quarter of an epoch's works. Add it to
  `NEUTRAL_FUNDERS` if it is a pool, a launchpad or an exchange, then cancel the epoch's root so that it is prepared again.
