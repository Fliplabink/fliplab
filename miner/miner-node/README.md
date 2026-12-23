# miner-node

Serves models, records activation fingerprints, signs transcripts, answers disputes and collects earnings.
Setup, configuration and hardware notes: `docs/miners.md`. Proof format: `docs/proofs.md`.

    pip install -e ../../packages/sdk-py -e .          # CPU demo models; add '.[transformers]' or '.[gpu]' for others
    infer-miner run                                    # registers if needed, then serves (see .env.example)
    infer-miner doctor MODEL                           # check this machine; needs no wallet and no chain
    infer-miner register | hash-model DIR | calibrate MODEL --against OTHER

Tests: `python -m pytest`. `test_units.py` runs against the real contracts on a private
anvil. Files that need torch, transformers, vLLM or anvil skip themselves when those are missing.
`test_vllm_backend.py` runs the real engine, on a GPU or with vLLM's CPU build. `../gpu-test` packages a test for a rented GPU.
`tools/` holds the scripts that trained, hashed and calibrated the two reference models.
