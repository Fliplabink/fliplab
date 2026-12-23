# chain

`inferd` is the node software of our own chain: Cosmos SDK 0.55, CometBFT 0.40 and an Ethereum-compatible virtual machine (`github.com/cosmos/evm` 0.8).
Validators stake the coin and make about one block a second. A block is final at once. The marketplace contracts and one end of the bridge are part
of the first block.

**State: a public test network runs on one server, with four validators. The real network has not started, and nobody outside the project has audited it.**

| Folder | Content |
|---|---|
| `app` | The modules and their settings |
| `x/issuance` | New coins: 10,000 a day, halved every 730 days, five times. One tenth to validators, the rest to `RewardReserve` |
| `bridge` | The bridge program: watches both chains, signs, delivers |
| `cmd/inferd` | The command, with `genesis fetch-swap`, `genesis build` and `bridge` |

| Network | Chain id | Number in wallets |
|---|---|---|
| Main | `fliplab-1` | 35470 |
| Test | `fliplab-testnet-1` | 35471 |
| Local | `fliplab-local-1` | 35472 |

## Try it

From the root of the repository, with Node 22, pnpm, Foundry and Go:

```
pnpm demo:chain            # four validators, a stand-in for Robinhood Chain and the bridge between them
pnpm demo:chain --check    # the same, then checks payments, rewards, transfers, forgeries, failures and a change of the signers
pnpm demo --l1             # the whole marketplace and the web app on it
go test ./...              # in this folder
```

## The coin

Ten tokens on Robinhood Chain are one coin here, so the chain starts with 100,000,000 coins for 1,000,000,000 tokens. The rate is a constant in `SwapVault`. Every amount that is stored, signed or limited in the bridge is in coins; the vault multiplies only where
tokens move. Amounts in the contracts (stakes, bonds, rewards) are a tenth of those on Robinhood Chain: `packages/config` writes them to `params.own.json`.

The coin has 18 decimals. Contracts can also use it as an ERC-20 at `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`: a balance there is the coin balance, so nothing is wrapped.
A plain payment of coins emits no `Transfer` event. A transfer through the ERC-20 address does.

## The bridge

- `SwapVault` holds the tokens on Robinhood Chain, `NativeGate` the coins here. The gate starts with every coin whose token has not been locked, and the vault always
  holds ten tokens for each coin outside the gate that came through it.
- The signers are the validators, with their voting power. More than two thirds must sign. Signatures are published on the gate, and anyone can deliver them.
- Each end pays out at most a daily limit. A guardian can stop payouts for three days, with a day between two pauses. The signers can replace the guardian.
- Transfers from Robinhood Chain are signed only when their block is final there, which took about 15 minutes on 2026-12-22.
- Coins made as rewards have no token behind them. No more can leave than has come in.
- A payout to a contract that refuses coins stays open until it accepts them. Nothing else is held up by it.
- Unlike the chain, the bridge does not punish a validator that signs a false transfer. The defence is the two-thirds rule, the daily limit and the guardian.

## Starting a network

1. `SwapVault` is deployed on Robinhood Chain, and holders lock tokens. They can take them back until it opens. Future validators lock their stake the same way.
2. `proposeOpening` names the bridge keys of the first validators, at least four. 48 hours later anyone can call `open`, and the list of locks is final.
3. `inferd genesis fetch-swap swap.json --robinhood-rpc <url> --vault <address>` reads the list.
4. In `packages/contracts`: `forge script script/Genesis.s.sol --tc Genesis` with `GENESIS_SWAP`, `GENESIS_TIME`, `GENESIS_CHAIN_ID`, `GENESIS_OUT` and the four roles (`GOV_MULTISIG`, `GUARDIAN`, `OPERATOR_VERIFIER`,
   `REWARD_SIGNER`) writes the contracts to a file.
5. `inferd genesis build swap.json contracts.json` makes the file of the first block. Each validator adds its stake with `inferd genesis gentx`, and `inferd genesis collect-gentxs` puts them together.
6. Everyone rebuilds the file and compares it before starting.

Stakers can change network settings by vote (three days, a third of the stake). New software has to be installed by the validators themselves; a vote only sets the date. No single key can do either.
