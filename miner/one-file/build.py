"""Builds the one-file miner: a notebook, and a shell script for people with a terminal. Both hold the same sources in plain text.

    python3 miner/one-file/build.py OUT_DIR --name NAME --symbol SYMBOL --server URL --site URL

SERVER is the marketplace's server (services/relay), which also passes customers' requests on to the miner.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("gpu_test_build", HERE.parent / "gpu-test/build.py")
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)

RPC = "https://rpc.mainnet.chain.robinhood.com"
FOLDER = "miner-files"

ABOUT = '''\
# It installs vLLM into its own folder on this rented machine, downloads one public model, tests the graphics card,
# and makes a new wallet for this miner. Then it shows what to send to that wallet, registers the miner in the
# marketplace and answers customers. Nobody is ever asked for a key or a password.
# It runs in the background. Everything it runs is in this file, in plain text.'''

CELL = '''\
# MINER. Menu Run, then Run All Cells. You do not need to change or read anything here.
#
@ABOUT@
# Run it again at any time to see how it is.

FILES = {}
@FILES@
import json
import sys
from pathlib import Path

folder = Path("miner-files").resolve()
sources = folder / "sources-@VERSION@"
for name, text in FILES.items():
    target = sources / name
    if not target.exists() or target.read_text(encoding="utf-8") != text:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
Path("@NAME@-LEAVE.ipynb").write_text(json.dumps(json.loads(r"""@LEAVE@"""), indent=1), encoding="utf-8")
sys.path.insert(0, str(sources / "one-file"))
import miner_panel

miner_panel.run(folder, json.loads("""@SETTINGS@"""))
'''

LEAVE = '''\
# LEAVE. Menu Run, then Run All Cells. The miner takes no new customers, finishes its jobs and gets its stake back.
# This cannot be undone. The page tells you when the machine can be destroyed.
import sys
from pathlib import Path

folder = Path("miner-files").resolve()
sys.path.insert(0, str(folder / "sources-@VERSION@" / "one-file"))
import miner_panel

miner_panel.leave(folder)
'''

HELP = '''\
**To start the miner, or to see how it is:** open the menu **Run** at the top and choose **Run All Cells**. You can do this as often as you like.

**To stop for good and get the stake back:** open the file **@NAME@-LEAVE.ipynb** in the file list and do the same there.

Whoever owns the rented machine could read what is on it, also the miner's key. So use this wallet for the miner only.
'''

SCRIPT = '''\
#!/usr/bin/env bash
# MINER. Run it with:  bash @NAME@.sh          To stop for good and get the stake back:  bash @NAME@.sh leave
#
@ABOUT@
# If the connection drops, run the same command again to see how it is.
set -euo pipefail

folder="$PWD/miner-files"
sources="$folder/sources-@VERSION@"
python=$(command -v python3 || command -v python) || { echo "Python 3 is missing on this machine."; exit 1; }

put() { mkdir -p "$(dirname "$sources/$1")"; cat > "$sources/$1.new"; mv "$sources/$1.new" "$sources/$1"; }

@FILES@
printf '%s\\n' '@SETTINGS@' > "$folder/settings.json"
if [ "${1:-}" = leave ]; then touch "$folder/leave"; fi
"$python" "$sources/one-file/one_miner.py" start "$folder"
"$python" "$sources/one-file/one_miner.py" watch "$folder"
'''


def sources() -> dict[str, str]:
    out = {k: v for k, v in gpu.sources().items() if k != "gpu-test/panel.py"}
    out["sdk-py/src/infer_sdk/abis.json"] = (gpu.ROOT / "packages/sdk-py/src/infer_sdk/abis.json").read_text(encoding="utf-8")
    for name in ("one_miner.py", "miner_panel.py", "tool.py"):
        out[f"one-file/{name}"] = (HERE / name).read_text(encoding="utf-8")
    return out


def notebook(code: str, help_text: str) -> dict:
    return {
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}, "language_info": {"name": "python"}},
        "cells": [
            {"cell_type": "code", "id": "miner", "execution_count": None, "outputs": [], "source": code.splitlines(keepends=True), "metadata": {"jupyter": {"source_hidden": True}}},
            {"cell_type": "markdown", "id": "help", "source": help_text.splitlines(keepends=True), "metadata": {}},
        ],
    }


def build(name: str, symbol: str, server: str, site: str, rpc: str = RPC) -> tuple[str, str]:
    settings = json.dumps({"name": name, "symbol": symbol, "server": server.rstrip("/"), "site": site.rstrip("/"), "rpc": rpc})
    if any(c in settings for c in "\\'\n"):
        raise ValueError("the settings must be plain text")
    files = sources()
    version = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:10]
    fixed = {"NAME": name, "VERSION": version, "SETTINGS": settings, "ABOUT": ABOUT}

    def put(text: str, **more: str) -> str:
        for key, value in {**fixed, **more}.items():
            text = text.replace(f"@{key}@", value)
        return text

    leave = json.dumps(notebook(put(LEAVE), "Open the menu **Run** at the top and choose **Run All Cells** to leave the marketplace.\n"))
    before, after = CELL.split("@FILES@")
    cell = put(before) + "".join(f"FILES[{path!r}] = {gpu.python_text(text)}\n\n" for path, text in files.items()) + put(after, LEAVE=leave)
    end = "END_OF_FILE_" + version
    parts = []
    for path, text in files.items():
        assert end not in text
        text = text if text.endswith("\n") or not text else text + "\n"
        parts.append(f"put {path} <<'{end}'\n{text}{end}\n\n")
    first, last = SCRIPT.split("@FILES@")
    return json.dumps(notebook(cell, put(HELP)), indent=1, ensure_ascii=False) + "\n", put(first) + "".join(parts) + put(last)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("out", type=Path)
    for name in ("name", "symbol", "server", "site"):
        p.add_argument(f"--{name}", required=True)
    p.add_argument("--rpc", default=RPC)
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    for suffix, text in zip((".ipynb", ".sh"), build(a.name, a.symbol, a.server, a.site, a.rpc)):
        path = a.out / (a.name + suffix)
        path.write_text(text, encoding="utf-8")
        print(f"{path}  {path.stat().st_size / 1e3:.0f} kB")


if __name__ == "__main__":
    main()
