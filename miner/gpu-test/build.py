"""Builds the GPU test as one notebook and one shell script. Both hold the same sources in plain text and nothing else.

    python3 miner/gpu-test/build.py OUT_DIR [--name NAME]     writes OUT_DIR/NAME.ipynb and OUT_DIR/NAME.sh

requirements.txt comes from:
    printf 'vllm==0.35.0\\nweb3>=7\\neth-account>=0.13\\neth-utils>=4\\neth-abi>=5\\nnetworkx==3.6.1\\n' |
      uv pip compile - --python-version 3.12 --python-platform x86_64-manylinux_2_28 --no-annotate --no-header
(networkx is held back so that the same list also installs on Python 3.11.)
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

CELL = '''\
# GPU TEST. Menu Run, then Run All Cells. You do not need to change or read anything here.
#
# It installs vLLM into its own folder on this rented machine, downloads two public models, measures speed,
# memory and the error of our work proofs, and writes one result file. It uses no wallet, no key and no account.
# The test runs in the background: you can lock the phone. Run it again at any time to see how far it is.
# Everything it runs is in this cell, in plain text.

FILES = {}
@FILES@
import sys
from pathlib import Path

folder = Path("gpu-test-files").resolve()
version = "@VERSION@"
sources = folder / "sources-@VERSION@"
for name, text in FILES.items():
    target = sources / name
    if not target.exists() or target.read_text(encoding="utf-8") != text:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
sys.path.insert(0, str(sources / "gpu-test"))
import panel

panel.show(folder, "@NAME@-result.json")
'''

HELP = '''\
**To start, or to see how far it is:** open the menu **Run** at the top and choose **Run All Cells**.

You can do this as often as you like. There is only ever one test, and it keeps its place.
'''

SCRIPT = '''\
#!/usr/bin/env bash
# GPU TEST. Run it with:  bash @NAME@.sh
#
# It installs vLLM into its own folder on this rented machine, downloads two public models, measures speed,
# memory and the error of our work proofs, and writes one result file. It uses no wallet, no key and no account.
# The test runs in the background: if the connection drops, run the same command again to see how far it is.
# Everything it runs is in this file, in plain text.
set -euo pipefail

folder="$PWD/gpu-test-files"
sources="$folder/sources-@VERSION@"
python=$(command -v python3 || command -v python) || { echo "Python 3 is missing on this machine."; exit 1; }

put() { mkdir -p "$(dirname "$sources/$1")"; cat > "$sources/$1.new"; mv "$sources/$1.new" "$sources/$1"; }

@FILES@
"$python" "$sources/gpu-test/runner.py" start "$folder"
code=0
"$python" "$sources/gpu-test/runner.py" watch "$folder" || code=$?
if [ -f "$folder/result.json" ]; then cp "$folder/result.json" "$PWD/@NAME@-result.json"; echo "Copied to: $PWD/@NAME@-result.json"; fi
exit $code
'''


def sources() -> dict[str, str]:
    """Path in the package -> text. Left out: the demo weights and the contract ABIs, which this test does not use."""
    out = {}
    for name, folder in (("sdk-py", ROOT / "packages/sdk-py"), ("miner-node", ROOT / "miner/miner-node")):
        for path in sorted((folder / "src").rglob("*")):
            if path.is_file() and path.suffix in (".py", ".json") and not {"weights", "__pycache__"} & set(path.parts) and path.name != "abis.json" and ".egg-info" not in str(path):
                out[f"{name}/{path.relative_to(folder)}"] = path.read_text(encoding="utf-8")
    out["miner-node/NOTICE"] = (ROOT / "miner/miner-node/NOTICE").read_text(encoding="utf-8")
    for name in ("runner.py", "gpu_test.py", "panel.py", "requirements.txt"):
        out[f"gpu-test/{name}"] = (HERE / name).read_text(encoding="utf-8")
    return out


def python_text(text: str) -> str:
    """A literal a person can read. Raw where possible, else an ordinary string."""
    if "'''" not in text and not text.endswith(("'", "\\")) and "\r" not in text:
        return "r'''" + text + "'''"
    return repr(text)


def fill(template: str, values: dict[str, str]) -> str:
    for key, value in values.items():
        if key != "FILES":
            template = template.replace(f"@{key}@", value)
    before, after = template.split("@FILES@")
    return before + values["FILES"] + after


def build(name: str) -> tuple[str, str]:
    files = sources()
    version = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:10]
    cell = fill(CELL, {"NAME": name, "VERSION": version, "FILES": "".join(f"FILES[{path!r}] = {python_text(text)}\n\n" for path, text in files.items())})
    scope: dict = {}
    exec(cell.split("import sys\nfrom pathlib import Path\n\nfolder")[0], scope)  # noqa: S102 - our own text: does it read back unchanged?
    assert scope["FILES"] == files
    notebook = {
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}, "language_info": {"name": "python"}},
        "cells": [
            {"cell_type": "code", "id": "gpu-test", "execution_count": None, "outputs": [], "source": cell.splitlines(keepends=True), "metadata": {"jupyter": {"source_hidden": True}}},
            {"cell_type": "markdown", "id": "help", "source": HELP.splitlines(keepends=True), "metadata": {}},
        ],
    }
    end = "END_OF_FILE_" + version
    parts = []
    for path, text in files.items():
        assert end not in text
        assert text.endswith("\n") or not text, path
        parts.append(f"put {path} <<'{end}'\n{text}{end}\n\n")
    return json.dumps(notebook, indent=1, ensure_ascii=False) + "\n", fill(SCRIPT, {"NAME": name, "VERSION": version, "FILES": "".join(parts)})


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("out", type=Path)
    p.add_argument("--name", default="gpu-test")
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    for suffix, text in zip((".ipynb", ".sh"), build(a.name)):
        path = a.out / (a.name + suffix)
        path.write_text(text, encoding="utf-8")
        print(f"{path}  {path.stat().st_size / 1e3:.0f} kB")


if __name__ == "__main__":
    main()
