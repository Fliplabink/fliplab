# Third-party notices

Fliplab's own code is under the MIT licence ([`LICENSE`](LICENSE)), except the folder `chain`, which is under the Apache License 2.0 ([`chain/LICENSE`](chain/LICENSE)).
The parts below come from others and keep their licences.

## Included in this repository

| Part | Where | Origin | Licence |
|---|---|---|---|
| Node application | `chain/app`, `chain/cmd` | Adapted from the example application `evmd` of [cosmos/evm](https://github.com/cosmos/evm). Changed: modules, settings, genesis, coin issuance and the bridge | Apache-2.0, [`chain/LICENSE`](chain/LICENSE) |
| Fingerprint format | `miner/miner-node/src/infer_miner/fingerprint/core.py` | NumPy port of [toploc](https://github.com/PrimeIntellect-ai/toploc) 0.1.6 | MIT, [`miner/miner-node/NOTICE`](miner/miner-node/NOTICE) |
| Forge Standard Library | `packages/contracts/lib/forge-std` | [foundry-rs/forge-std](https://github.com/foundry-rs/forge-std) | MIT or Apache-2.0, in the folder |
| Hanken Grotesk, Geist Mono | `apps/web/src/fonts` | [Hanken Design Co.](https://github.com/marcologous/hanken-grotesk), [Vercel](https://github.com/vercel/geist-font) | SIL Open Font License 1.1, [`OFL.txt`](apps/web/src/fonts/OFL.txt) |

## Downloaded when you build or run it

Libraries are named with their exact versions in `pnpm-lock.yaml`, `chain/go.sum` and the `pyproject.toml` files. Each has its own licence.
Models are not part of this repository. The miner downloads Qwen2.5-0.5B-Instruct and Qwen2.5-1.5B-Instruct (Apache-2.0) from Hugging Face.
The two small demo models in the miner package were made for this project.

Names and logos of other projects belong to their owners. Their mention does not mean that they support this project.
