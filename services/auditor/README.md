# auditor

Samples recorded work with a commit-reveal seed, re-runs one turn with the claimed weights, reports the result through
`DisputeManager.reportAudit`, rules on disputes the miner has answered and executes verdicts after the appeal window.
It sends nothing while there is nothing to do: no seed is committed before the first miner has registered, and none is
revealed for an epoch without work.
When it cannot check something it records `inconclusive` and sends nothing. Selection rule and checks: `docs/proofs.md`.

    pip install -e ../../packages/sdk-py -e ../../miner/miner-node -e .
    infer-auditor run                # see .env.example; AUDITOR_KEY is the operator verifier or a verifier signing key
    infer-auditor sample 20808       # recompute which work an epoch samples; sends nothing

`AUDITOR_MODELS_DIR` holds one directory per model; a directory is matched by the hash of its files. The two demo
models are built in. With `AUDITOR_FETCH_MODELS=1` it downloads every model of the network's list that is missing there, and work with
such a model waits until the copy is complete. A large model leaves the memory after ten minutes without a check. HTTP: `GET /health`, `/audits`, `/disputes`, `/epochs/:epoch/sample` (the
draw as it was stored when the epoch was sampled). Each address may make `RATE_LIMIT_PER_MIN` requests (120), without `/health`.
A check that ends the process three times is not tried again and is recorded as `inconclusive`.
Tests: `python -m pytest` (the end-to-end test needs `anvil` and `forge`).
