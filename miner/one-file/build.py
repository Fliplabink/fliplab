"""Builds the one-file miner: a notebook, and a shell script for people with a terminal. Both hold the same sources in plain text.
And the miner for people's own computers (home.py): one Python program with the sources, and for Windows and Mac a short starter that
fetches Python, compares the program with its known hash and runs it.

    python3 miner/one-file/build.py OUT_DIR --name NAME --symbol SYMBOL --server URL --site URL

requirements-windows.txt and requirements-macos.txt are resolved from the packages of ../miner-node/pyproject.toml with torch and transformers at
the versions of ../gpu-test/requirements.txt: `uv pip compile - -c ../gpu-test/requirements.txt --python-version 3.12 --python-platform
x86_64-pc-windows-msvc` or `aarch64-apple-darwin` (with MACOSX_DEPLOYMENT_TARGET=14.0) `--only-binary :all: --no-annotate --no-header`.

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
# and makes a key for the work. Your stake stays in the name of your main wallet: you type its public address, and stake
# on the website. Then this registers the miner in the marketplace and answers customers. Nobody is ever asked for a
# private key, recovery words or a password.
# It runs in the background. Everything it runs is in this file, in plain text.'''

CELL = '''\
# MINER. Menu Run, then Run All Cells. You do not need to change or read anything here. A box below may ask for an address.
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
# LEAVE. Menu Run, then Run All Cells. It says how to leave: the miner takes no new customers, finishes its jobs and the stake comes back.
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

**Your main wallet:** the first start asks for its address, which is public. Never type its private key or recovery words, here or anywhere.

Whoever owns the rented machine could read what is on it, also the mining key. That key cannot take your stake, but false work done with it can cost the stake. If you think that somebody has it, open the miner page of the website with your main wallet and replace it.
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
if [ "${1:-}" = newkey ]; then exec "$python" "$sources/one-file/one_miner.py" newkey "$folder"; fi
"$python" "$sources/one-file/one_miner.py" owner "$folder"
"$python" "$sources/one-file/one_miner.py" start "$folder"
"$python" "$sources/one-file/one_miner.py" watch "$folder"
'''


HOME = '''\
# MINER for your own computer. The starters for Windows and Mac fetch and run this file; you do not need to open it.
#
# It installs PyTorch into its own folder, downloads one public model and tests this computer. Only when the test is passed it
# makes a key for the work. The stake stays in the name of the main wallet, whose public address you type; you stake on the
# website. Nobody is ever asked for a private key, recovery words or a password.
# Everything it runs is in this file, in plain text.

FILES = {}
@FILES@
import json
import sys
from pathlib import Path

base = Path(sys.argv[1]).resolve()
sources = base / "files" / "sources-@VERSION@"
for name, text in FILES.items():
    target = sources / name
    if not target.exists() or target.read_text(encoding="utf-8") != text:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
sys.path.insert(0, str(sources / "gpu-test"))
sys.path.insert(0, str(sources / "one-file"))
import home

sys.exit(home.main(base / "files", json.loads("""@SETTINGS@"""), sys.argv[2:]))
'''

UV = "https://files.pythonhosted.org/packages/"
UV_MAC = ("4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl", "facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee")
UV_WINDOWS = ("bf/58/06a44d31faa6c149eb8ff52b5f8788a1a7ab49a99600d648c49c96d0f53d/uv-0.14.0-py3-none-win_amd64.whl", "bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3")

MAC = '''\
#!/bin/bash
# MINER for a Mac with an Apple chip. Paste this into Terminal:
#   curl -fsSL @SITE@/files/@NAME@-mac.sh | bash
# To test the Mac only, without a wallet:  curl -fsSL @SITE@/files/@NAME@-mac.sh | bash -s check
#
# It puts everything into the folder @NAME@ in your home folder: Python, the program and two files to start and leave with a double click.
set -euo pipefail

main() {
  if [ "$(uname -s)" != Darwin ]; then echo "This file is for a Mac."; exit 1; fi
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" != 1 ]; then echo "This Mac has an Intel processor. The miner needs an Apple chip (M1 or newer)."; exit 1; fi
  base="$HOME/@NAME@"
  mkdir -p "$base/files/tools"
  cd "$base"
  same() { [ -f "$1" ] && [ "$(shasum -a 256 "$1" | cut -d" " -f1)" = "$2" ]; }
  if [ ! -x files/tools/uv ]; then
    echo "Fetching the installer ..."
    curl -fsSL --retry 3 -o files/tools/uv.whl "@UV_MAC_URL@"
    same files/tools/uv.whl @UV_MAC_SHA@ || { echo "The download is damaged. Run it again."; exit 1; }
    unzip -p files/tools/uv.whl "*.data/scripts/uv" > files/tools/uv.new
    chmod +x files/tools/uv.new
    mv files/tools/uv.new files/tools/uv
    rm files/tools/uv.whl
  fi
  if [ ! -x files/venv/bin/python ]; then
    echo "Fetching Python ..."
    UV_NO_CONFIG=1 UV_PYTHON_INSTALL_DIR="$base/files/python" files/tools/uv venv --quiet --clear --no-project --managed-python --python 3.12 files/venv
  fi
  if ! same files/program.py @PROGRAM_SHA@; then
    curl -fsSL --retry 3 -o files/program.new "@SITE@/files/@NAME@-home.py"
    same files/program.new @PROGRAM_SHA@ || { echo "The download is damaged. Wait a minute and run it again."; exit 1; }
    mv files/program.new files/program.py
  fi
  for action in Start Leave; do
    word=$([ $action = Leave ] && echo leave || echo start)
    printf '#!/bin/bash\\ncd "$(dirname "$0")" && exec arch -arm64 files/venv/bin/python -X utf8 files/program.py . %s\\n' "$word" > "$action.command"
    chmod +x "$action.command"
  done
  exec arch -arm64 files/venv/bin/python -X utf8 files/program.py "$base" "$@"
}

main "$@"
'''

WINDOWS = '''\
# MINER for Windows. Open PowerShell and paste this:
#   irm @SITE@/files/@NAME@-windows.ps1 | iex
# To test the computer only, without a wallet:  & ([scriptblock]::Create((irm @SITE@/files/@NAME@-windows.ps1))) check
#
# It puts everything into the folder @NAME@ in your user folder: Python, the program and two files to start and leave with a double click.
param([string]$Action = "start")

& {
  param([string]$Action)
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"  # the progress bar slows downloads down
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64" -and $env:PROCESSOR_ARCHITEW6432 -ne "AMD64") { Write-Host "The miner needs 64-bit Windows on an Intel or AMD processor."; return }
  $base = Join-Path $env:USERPROFILE "@NAME@"
  $files = Join-Path $base "files"
  $uv = Join-Path $files "tools\\uv.exe"
  $python = Join-Path $files "venv\\Scripts\\python.exe"
  $program = Join-Path $files "program.py"
  New-Item -ItemType Directory -Force (Join-Path $files "tools") | Out-Null
  function Same($path, $hash) { (Test-Path -LiteralPath $path) -and ((Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash -eq $hash) }
  if (-not (Test-Path -LiteralPath $uv)) {
    Write-Host "Fetching the installer ..."
    $wheel = Join-Path $files "tools\\uv.zip"
    Invoke-WebRequest -UseBasicParsing "@UV_WINDOWS_URL@" -OutFile $wheel
    if (-not (Same $wheel "@UV_WINDOWS_SHA@")) { Write-Host "The download is damaged. Run it again."; return }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($wheel)
    try { [IO.Compression.ZipFileExtensions]::ExtractToFile(($zip.Entries | Where-Object { $_.FullName -like "*.data/scripts/uv.exe" } | Select-Object -First 1), $uv, $true) } finally { $zip.Dispose() }
    Remove-Item -LiteralPath $wheel
  }
  if (-not (Test-Path -LiteralPath $python)) {
    Write-Host "Fetching Python ..."
    $env:UV_NO_CONFIG = "1"
    $env:UV_PYTHON_INSTALL_DIR = Join-Path $files "python"
    & $uv venv --quiet --clear --no-project --managed-python --python 3.12 (Join-Path $files "venv")
    if ($LASTEXITCODE -ne 0) { Write-Host "Python could not be fetched. Run it again."; return }
  }
  if (-not (Same $program "@PROGRAM_SHA@")) {
    Invoke-WebRequest -UseBasicParsing "@SITE@/files/@NAME@-home.py" -OutFile "$program.new"
    if (-not (Same "$program.new" "@PROGRAM_SHA@")) { Write-Host "The download is damaged. Wait a minute and run it again."; return }
    Move-Item -Force -LiteralPath "$program.new" $program
  }
  foreach ($word in "Start", "Leave") {
    $lines = "@echo off", 'cd /d "%~dp0"', "files\\venv\\Scripts\\python.exe -X utf8 files\\program.py . $($word.ToLower())", "pause"
    Set-Content -LiteralPath (Join-Path $base "$word.cmd") -Value $lines -Encoding ASCII
  }
  & $python -X utf8 $program $base $Action
} $Action
'''


def sources() -> dict[str, str]:
    out = {k: v for k, v in gpu.sources().items() if k != "gpu-test/panel.py"}
    out["sdk-py/src/infer_sdk/abis.json"] = (gpu.ROOT / "packages/sdk-py/src/infer_sdk/abis.json").read_text(encoding="utf-8")
    for name in ("one_miner.py", "miner_panel.py", "tool.py"):
        out[f"one-file/{name}"] = (HERE / name).read_text(encoding="utf-8")
    return dict(sorted(out.items()))  # Windows lists files in another order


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


def home_sources() -> dict[str, str]:
    out = {k: v for k, v in sources().items() if k not in ("gpu-test/gpu_test.py", "gpu-test/requirements.txt")}
    for name in ("home.py", "requirements-windows.txt", "requirements-macos.txt"):
        out[f"one-file/{name}"] = (HERE / name).read_text(encoding="utf-8")
    return dict(sorted(out.items()))  # Windows lists files in another order


def build_home(name: str, symbol: str, server: str, site: str, rpc: str = RPC) -> dict[str, str]:
    """End of the file name -> text."""
    site = site.rstrip("/")
    settings = json.dumps({"name": name, "symbol": symbol, "server": server.rstrip("/"), "site": site, "rpc": rpc})
    if any(c in settings for c in "\\'\n$`"):
        raise ValueError("the settings must be plain text")
    files = home_sources()
    version = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:10]
    program = gpu.fill(HOME, {"VERSION": version, "SETTINGS": settings, "FILES": "".join(f"FILES[{path!r}] = {gpu.python_text(text)}\n\n" for path, text in files.items())})
    fixed = {
        "NAME": name, "SITE": site, "PROGRAM_SHA": hashlib.sha256(program.encode()).hexdigest(),
        "UV_MAC_URL": UV + UV_MAC[0], "UV_MAC_SHA": UV_MAC[1], "UV_WINDOWS_URL": UV + UV_WINDOWS[0], "UV_WINDOWS_SHA": UV_WINDOWS[1],
    }
    out = {"-home.py": program, "-mac.sh": MAC, "-windows.ps1": WINDOWS}
    for end in ("-mac.sh", "-windows.ps1"):
        for key, value in fixed.items():
            out[end] = out[end].replace(f"@{key}@", value)
    return out


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("out", type=Path)
    for name in ("name", "symbol", "server", "site"):
        p.add_argument(f"--{name}", required=True)
    p.add_argument("--rpc", default=RPC)
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    settings = (a.name, a.symbol, a.server, a.site, a.rpc)
    for suffix, text in {**dict(zip((".ipynb", ".sh"), build(*settings))), **build_home(*settings)}.items():
        path = a.out / (a.name + suffix)
        path.write_text(text, encoding="utf-8", newline="\n")
        print(f"{path}  {path.stat().st_size / 1e3:.0f} kB")


if __name__ == "__main__":
    main()
