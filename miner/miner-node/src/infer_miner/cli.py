"""infer-miner: download | doctor | run | register | hash-model | calibrate."""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path


def _settings():
    from .config import Settings, load

    return load(Settings)


def cmd_run(_: argparse.Namespace) -> int:
    import uvicorn

    from .app import build_app

    s = _settings()
    app = build_app(s)
    server = uvicorn.Server(uvicorn.Config(app, host=s.HOST, port=s.PORT, log_level="warning", timeout_graceful_shutdown=20))
    replaced = []

    def stop() -> None:
        replaced.append(True)
        server.should_exit = True

    app.state.worker.on_replaced = stop
    server.run()
    if replaced:
        print("error: the owner of this miner has authorized another mining key. This one has stopped", file=sys.stderr)
    return 1 if replaced or not server.started else 0


def cmd_register(_: argparse.Namespace) -> int:
    from .app import build_app

    app = build_app(_settings(), start_worker=False)
    app.state.engine.chain.check_chain_id()
    print(app.state.worker.register())
    return 0


def cmd_hash_model(a: argparse.Namespace) -> int:
    from .models.hashing import context_length, count_parameters, manifest, model_hash

    if a.manifest:
        sys.stdout.write(manifest(a.path))
    print(json.dumps({"modelHash": model_hash(a.path), "parameters": count_parameters(a.path), "contextLength": context_length(a.path)}, indent=2))
    return 0


def cmd_download(a: argparse.Namespace) -> int:
    from .models.download import download

    print(download(a.model, a.to, lambda text: print(text, file=sys.stderr)))
    return 0


def cmd_calibrate(a: argparse.Namespace) -> int:
    from functools import partial

    from .calibrate import calibrate, merge_measurement
    from .models.registry import ModelSpec, describe, load_backend, runtime_options

    spec, others = ModelSpec.parse(a.model), [ModelSpec.parse(text) for text in a.against]
    info, options = describe(spec), json.loads(a.options)

    def loader(s: ModelSpec):
        return partial(load_backend, s.path, s.runtime, **runtime_options(s.runtime, options))

    report = calibrate(info.model_id, info.model_hash, loader(spec), {"same machine, prefill": None}, {o.model_id: loader(o) for o in others}, a.max_tokens)
    print(json.dumps(report, indent=2))
    if not others:
        print("No --against model given, so no tolerance was derived.", file=sys.stderr)
    if a.out:
        merge_measurement(a.out, "fingerprints", info.model_id, report)
    return 0


def cmd_doctor(a: argparse.Namespace) -> int:
    from .doctor import examine
    from .models.registry import ModelSpec

    report = examine(ModelSpec.parse(a.model), a.data_dir, a.turns, a.max_tokens, json.loads(a.options), a.audit_on, a.min_speed)
    if a.out:
        a.out.write_text(json.dumps(report, indent=2) + "\n")
    if a.json:
        print(json.dumps(report, indent=2))
    else:
        for c in report["checks"]:
            print(f"{c['state']:<5} {c['check']}: {c['detail']}")
        print("\nThis machine can do the work." if report["ready"] else "\nNot ready: see the lines marked fail.")
        print("It does not say what you would earn, and it does not test your public address, stake or wallet.")
    return 0 if report["ready"] else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="infer-miner", description="Serve models to the compute network.")
    sub = p.add_subparsers(dest="command", required=True)
    d = sub.add_parser("doctor", help="check this machine and a model before staking; needs no wallet and no chain")
    d.add_argument("model", help="same syntax as one entry of MODELS")
    d.add_argument("--data-dir", type=Path, default=Path("./data"))
    d.add_argument("--turns", type=int, default=4, choices=range(1, 21), metavar="1-20")
    d.add_argument("--max-tokens", type=int, default=96)
    d.add_argument("--options", default="{}", help="JSON of extra runtime arguments, like VLLM_OPTIONS")
    d.add_argument("--audit-on", metavar="DEVICE", help="repeat the work on this device to check it, for example cpu, as auditors do (transformers only)")
    d.add_argument("--min-speed", type=float, default=0, help="tokens per second below which the machine is not ready")
    d.add_argument("--out", type=Path, help="also write the full report to this file")
    d.add_argument("--json", action="store_true", help="print the full report")
    d.set_defaults(fn=cmd_doctor)
    sub.add_parser("run", help="register if needed, then serve (configuration comes from the environment)").set_defaults(fn=cmd_run)
    sub.add_parser("register", help="register or update this miner on-chain and exit").set_defaults(fn=cmd_register)
    h = sub.add_parser("hash-model", help="print the model hash of a weights directory")
    h.add_argument("path", type=Path)
    h.add_argument("--manifest", action="store_true", help="also print the per-file manifest")
    h.set_defaults(fn=cmd_hash_model)
    w = sub.add_parser("download", help="fetch the exact files of a model of this network and print where they are")
    w.add_argument("model")
    w.add_argument("--to", type=Path, default=Path("./models"))
    w.set_defaults(fn=cmd_download)
    c = sub.add_parser("calibrate", help="measure fingerprint errors and derive a tolerance")
    c.add_argument("model", help="same syntax as one entry of MODELS")
    c.add_argument("--against", action="append", default=[], help="another model that must be told apart (repeatable)")
    c.add_argument("--max-tokens", type=int, default=96)
    c.add_argument("--options", default="{}", help="JSON of extra runtime arguments, as for doctor")
    c.add_argument("--out", type=Path, help="merge the report into this JSON file, e.g. docs/measurements.json")
    c.set_defaults(fn=cmd_calibrate)
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    from .chain import ChainError
    from .config import ConfigError

    try:
        return a.fn(a)
    except (ConfigError, ChainError, FileNotFoundError, ValueError, RuntimeError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
