"""infer-auditor: run the service, or recompute the sample of an epoch from the chain."""

from __future__ import annotations

import argparse
import json
import logging
import sys

from infer_miner.chain import ChainError
from infer_miner.config import ConfigError

from .config import load_settings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="infer-auditor", description="Sampled audits and dispute verdicts.")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("run", help="run the service (default)")
    sample = sub.add_parser("sample", help="read the chain and print which work an epoch samples; sends nothing")
    sample.add_argument("epoch", type=int)
    a = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        s = load_settings()
        if a.command == "sample":
            from .app import build_auditor
            from .store import Store

            auditor = build_auditor(s, store=Store(":memory:"))
            auditor.scan_events()
            seed, weak, samples, works = auditor.draw_epoch(a.epoch)
            print(json.dumps({"epoch": a.epoch, "seed": seed, "weak": weak, "works": works, "samples": [vars(x) for x in samples]}, indent=2))
            return 0
        import uvicorn

        from .app import build_app

        uvicorn.run(build_app(s), host=s.HOST, port=s.PORT, log_level="warning")
        return 0
    except (ConfigError, ChainError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
