"""Model hash (SPEC section 5) and facts read straight from a weights directory."""

from __future__ import annotations

import fnmatch
import hashlib
import json
import os
import struct
from pathlib import Path

#: Files that decide what the model computes: weights, tokenizer, chat template and architecture config.
INCLUDED = (
    "*.safetensors", "*.safetensors.index.json", "*.bin", "*.bin.index.json", "*.gguf", "*.model",
    "tokenizer*", "vocab*", "merges.txt", "special_tokens_map.json", "added_tokens.json", "chat_template*",
    "config.json", "generation_config.json",
)


def model_files(root: Path) -> list[Path]:
    out = []
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root)
        if any(part.startswith(".") for part in rel.parts) or not p.is_file():
            continue
        if any(fnmatch.fnmatch(p.name, pat) for pat in INCLUDED):
            out.append(p)
    return out


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while block := f.read(8 << 20):
            h.update(block)
    return h.hexdigest()


def manifest(root: Path, cache: Path | None = None) -> str:
    root = Path(root)
    files = model_files(root)
    if not any(p.suffix in (".safetensors", ".bin", ".gguf") for p in files):
        raise FileNotFoundError(f"no weight files in {root}")
    known: dict[str, list] = {}
    if cache and cache.exists():
        try:
            known = json.loads(cache.read_text())
        except ValueError:
            known = {}
    lines = []
    for p in files:
        st = p.stat()
        key, stamp = str(p.resolve()), [st.st_size, st.st_mtime_ns]
        entry = known.get(key)
        digest = entry[2] if entry and entry[:2] == stamp else _sha256(p)
        known[key] = [*stamp, digest]
        lines.append((p.relative_to(root).as_posix(), digest))
    if cache:
        cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache.with_suffix(".tmp")
        tmp.write_text(json.dumps(known))
        os.replace(tmp, cache)
    return "".join(f"{digest}  {rel}\n" for rel, digest in sorted(lines))


def model_hash(root: Path, cache: Path | None = None) -> str:
    return "0x" + hashlib.sha256(manifest(root, cache).encode("utf-8")).hexdigest()


def safetensors_header(path: Path) -> dict:
    with path.open("rb") as f:
        (size,) = struct.unpack("<Q", f.read(8))
        if size > 100 << 20:
            raise ValueError(f"{path.name}: header is too large")
        header = json.loads(f.read(size))
    header.pop("__metadata__", None)
    return header


def count_parameters(root: Path) -> int:
    total = 0
    for p in sorted(Path(root).rglob("*.safetensors")):
        for info in safetensors_header(p).values():
            n = 1
            for d in info["shape"]:
                n *= d
            total += n
    if not total:
        raise ValueError(f"{root} has no safetensors weights to count parameters from")
    return total


def context_length(root: Path) -> int:
    cfg = json.loads((Path(root) / "config.json").read_text())
    cfg = cfg.get("text_config", cfg)
    for key in ("context_length", "max_position_embeddings", "n_positions"):
        if isinstance(cfg.get(key), int):
            return cfg[key]
    raise ValueError("config.json does not state a context length")
