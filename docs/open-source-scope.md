# What is published, and what is not

## Published

| Part | Why |
|---|---|
| All contracts with their tests and deploy scripts | Whoever sends money to them must be able to read them |
| Protocol, signatures, test vectors, SDKs, command line tool | Anyone can write their own client |
| Miner node and the notebook for rented machines | Miners must know what they run |
| Auditor, sampling rule, tolerances and measurements | Miners and buyers must be able to check the checks |
| Gateway, indexer, API, evidence store, keeper, marketplace, MCP server, relay | Anyone can host them |
| Web app and user documents | So that the page can be compared with the source |
| Node software and bridge of our own chain | Validators and holders depend on it |

## Kept private

| Part | Why |
|---|---|
| Keys, recovery phrases, passwords, access tokens | They have never been in a repository |
| Values of environment variables. The names are in `.env.example` files | They belong to one installation |
| The program and runbook with which the operator launches and runs the public service | They describe accounts, timing and handling of keys. Nothing in this repository needs them |
| Set-up of the hosted test network and of validator servers | The same |
| Databases, logs, evidence files, requests of users | They belong to users |
| Internal notes, drafts and the history of the private repository | They contain personal and unfinished material |

The checks that protect money are all public. None of them depends on a secret method.

## How a release is made

1. A program exports the committed files that are on a list. A file that is on neither the "publish" nor the "keep private" list stops the export.
2. It looks for private words, addresses, paths, forbidden kinds of files, picture metadata and broken links, and stops at the first finding.
3. The copy is tested by itself, without the private repository.
4. A bot commits it here. `.export-manifest.json` holds the SHA-256 of every file, made when the copy was written.

To check a copy: `python3 scripts/verify-manifest.py`.
