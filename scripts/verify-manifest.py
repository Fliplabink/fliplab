#!/usr/bin/env python3
"""Compares the committed files with .export-manifest.json, which was written when this copy was exported."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
expected = json.loads((root / ".export-manifest.json").read_text())
listed = subprocess.run(["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True, text=True).stdout
present = {f for f in listed.split("\0") if f and f != ".export-manifest.json"}
wrong = [f"missing: {f}" for f in sorted(expected.keys() - present)] + [f"not in the manifest: {f}" for f in sorted(present - expected.keys())]
wrong += [f"changed: {f}" for f in sorted(present & expected.keys()) if hashlib.sha256((root / f).read_bytes()).hexdigest() != expected[f]]
print("\n".join(wrong) if wrong else f"{len(expected)} files match the manifest")
sys.exit(bool(wrong))
