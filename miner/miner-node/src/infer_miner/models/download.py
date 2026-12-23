"""Fetches the exact files of a model in data/sources.json. The model hash covers all of them, so nothing may be missing or newer."""

from __future__ import annotations

import hashlib
import json
import os
import time
from importlib import resources
from pathlib import Path
from typing import Any, Callable

import httpx


def sources() -> dict[str, dict[str, Any]]:
    return {m["modelId"]: m for m in json.loads((resources.files("infer_miner") / "data" / "sources.json").read_text())}


def _digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _fetch(client: httpx.Client, url: str, part: Path) -> None:
    have = part.stat().st_size if part.exists() else 0
    with client.stream("GET", url, headers={"Range": f"bytes={have}-"} if have else {}) as r:
        if r.status_code == 416:
            return  # complete already; the check decides
        r.raise_for_status()
        with part.open("ab" if r.status_code == 206 else "wb") as f:
            for block in r.iter_bytes(1 << 20):
                f.write(block)


def download(model_id: str, to: Path, say: Callable[[str], None] = lambda _: None, tries: int = 6, client: httpx.Client | None = None) -> Path:
    """Returns TO/MODEL_ID. Files that are there and right are kept, and a partial download goes on where it stopped."""
    source = sources().get(model_id)
    if source is None:
        raise ValueError(f"{model_id} is not a model of this network. Known: {', '.join(sources())}")
    folder = Path(to) / model_id
    folder.mkdir(parents=True, exist_ok=True)
    client = client or httpx.Client(timeout=60, follow_redirects=True)
    for f in source["files"]:
        path = folder / f["name"]
        if path.exists() and path.stat().st_size == f["size"] and _digest(path) == f["sha256"]:
            continue
        say(f"{model_id}: {f['name']}, {f['size'] / 1e6:.0f} MB")
        part = path.with_name(path.name + ".part")
        for attempt in range(tries):
            try:
                _fetch(client, f"https://huggingface.co/{source['repo']}/resolve/{source['revision']}/{f['name']}", part)
                if part.stat().st_size == f["size"] and _digest(part) == f["sha256"]:
                    os.replace(part, path)
                    break
                part.unlink()
                problem = "the file is not the expected one"
            except (httpx.HTTPError, OSError) as e:
                problem = f"{type(e).__name__}: {e}"
            if attempt + 1 == tries:
                raise RuntimeError(f"{f['name']} could not be downloaded: {problem}")
            time.sleep(min(20, 2**attempt))
    return folder
