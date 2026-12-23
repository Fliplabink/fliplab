# Security model

[Back to the README](../README.md) · [Internal review](security-review.md) · [Report a weakness](../SECURITY.md)

**No outside party has audited this code.** The internal review was made by automated agents and is not an audit.

## What is protected, and how

| Risk | Protection | What remains |
|---|---|---|
| A miner runs a cheaper model | Fingerprints of the hidden states, random samples re-run by an auditor, loss of the whole stake | Most work is never checked. A sample can be missed. 8-bit versions of the same model are rarely detected |
| A miner takes the money and does not deliver | Escrow, deadlines, refunds, signed totals per turn | The buyer loses time, and at most one turn |
| A buyer does not pay | The miner serves the next turn only against a signed total | At most one turn |
| A buyer makes false accusations | Bond, evidence, 48-hour appeal window | The operator rules at first |
| Changed evidence | Its SHA-256, the transcript root and the fingerprint commitment are on-chain | Anyone with the hash can read the full text of the conversation |
| A signature is used twice or elsewhere | EIP-712 domains with chain and contract, nonces, expiry | |
| An administrator takes user funds | No withdrawal function for users' balances, no proxies, parameters inside limits written in the code, 48-hour timelock | See the next table |
| A stolen gateway | It holds no keys and no funds of users | It sees the prompts that pass through it |
| A miner's address points into a private network | Public addresses only, checked and pinned, no redirects | |

## Who has which power

| Key | At once | After 48 hours | Never |
|---|---|---|---|
| Governance wallet, also guardian | Pause new work, cancel reward lists, halt verdicts, acquit a miner | Change parameters inside the limits, approve verifiers, replace the operator's keys | Withdraw escrow, deposits or stakes |
| Operator verifier, until three verifiers are active | Rule on disputes, report audits, clear payments early | Its fraud verdicts are carried out unless they are stopped in the appeal window | Choose where a taken stake goes |
| Reward signer | Post reward lists, which can be cancelled for 2 days | | Pay out more than the epoch's budget |
| Keeper | Send transactions that anyone may send | | |

Together, the governance wallet and the operator can take the stake of any miner. In the planned set-up the governance and guardian rights are one wallet with a single key.
A multisig is better, and moving there needs no new contracts. The contracts cannot be upgraded, so a defect means new addresses and a migration.

## What publishing the source changes

The contracts, the web app and the miner's program can be read by users in any case. So the protections do not rely on secrecy. These points deserve attention because everything is public:

| Public knowledge | What someone could do with it | Answer |
|---|---|---|
| Tolerances and the 8-bit result | Serve an 8-bit version, which mostly passes | Buyers are told so. Better methods and more measurements are needed |
| Size of the sample (2.5% by default) | Work out the chance of being caught | The stake has to outweigh the gain. Small stakes deter less |
| The sampling rule | Nothing before the seed is known. The auditor knows it early in the epoch and could tell a miner | More than one auditor. Until then, trust in the operator |
| How rewards are divided | Trade with oneself where rewards exceed the cost of 15% | Limits by payment and the exclusions in [`rewards-method.md`](rewards-method.md). They make it costly, not impossible |
| Limits of the services | Load them just below the limits | Limits per address, and a proxy of the host's choice in front |
| The code | Run a copy under a similar name, for fraud | Only addresses on the website and in this repository count |

## Static analysis

Slither runs for every change and stops it at any finding of high impact. One such finding was read by the project and is listed as an exception in [`slither.db.json`](../packages/contracts/slither.db.json): the bridge gate of the own chain sends coins to an address it is given (`NativeGate._payOut`). Address and amount are signed by more than two thirds of the validators' power, a transfer is marked as paid before the coins leave, and the function cannot be entered twice. That contract is not part of the marketplace on Robinhood Chain. Findings of medium impact are printed in the log of the check and do not stop it. This is the project's own reading, not an audit.

## Before you put money in

- Use only amounts you can lose until an independent audit exists.
- Compare the contract addresses with the website.
- Do not send secrets or personal data in prompts.
- If you host the services, read [`configuration.md`](configuration.md), and keep each key on the machine that needs it.
