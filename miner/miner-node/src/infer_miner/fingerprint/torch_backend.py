"""Fingerprints from torch tensors. Uses the `toploc` library where it is installed, else the NumPy port."""

from __future__ import annotations

from functools import lru_cache

from . import core


@lru_cache(maxsize=1)
def library_available() -> bool:
    try:
        import toploc  # noqa: F401
    except (ImportError, OSError):
        return False
    return True


def build_fingerprints_torch(hidden) -> bytes:
    """hidden: torch tensor [generated tokens, hidden size] on any device."""
    import torch

    if hidden.shape[0] == 0:
        return b""
    hidden = hidden.detach().to(torch.bfloat16).contiguous()
    if not library_available():
        return core.build_fingerprints(tensor_bits(hidden))
    from toploc import build_proofs_bytes

    proofs = build_proofs_bytes(
        [row for row in hidden.cpu()], decode_batching_size=core.DECODE_BATCH, topk=core.TOPK, skip_prefill=True
    )
    # The library logs and returns all-zero proofs on an internal error. Publishing those would look like fraud.
    if any(p[:2] == b"\x00\x00" for p in proofs):
        raise RuntimeError("toploc could not build a proof for this turn")
    return b"".join(proofs)


def tensor_bits(hidden):
    """torch tensor -> NumPy array of raw bfloat16 bits."""
    import torch

    return hidden.detach().to(torch.bfloat16).cpu().contiguous().view(torch.uint16).numpy()
