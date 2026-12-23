"""NumPy implementation of the TOPLOC proof format.

Ported from the `toploc` library 0.1.6 (MIT, see NOTICE). For the same bfloat16 activations it writes the
same bytes as the library, so GPU miners can use the library and CPU machines can check them, and the reverse.

One chunk covers up to 32 generated tokens:
  1. concatenate the final hidden states of those tokens as bfloat16 and flatten them;
  2. take the 128 entries with the largest absolute value: positions x, raw 16-bit patterns y;
  3. find the largest modulus m <= 65497 for which x mod m has no repeats;
  4. interpolate the polynomial of degree 127 through (x mod m, y) over the prime field of 65497;
  5. write m, then the 128 coefficients from the constant term up, each as two big-endian bytes.
"""

from __future__ import annotations

from functools import lru_cache

import numpy as np

PRIME = 65497
MIN_MODULUS = 2**15
TOPK = 128
DECODE_BATCH = 32
CHUNK_BYTES = 2 + 2 * TOPK
NO_MATCH = float(2**64)


def to_bfloat16_bits(values: np.ndarray) -> np.ndarray:
    """float32 -> raw bfloat16 bits, rounding half to even (what torch does on `.to(bfloat16)`)."""
    if values.dtype == np.uint16:
        return values
    bits = np.ascontiguousarray(values, dtype=np.float32).view(np.uint32).astype(np.uint64)
    out = ((bits + 0x7FFF + ((bits >> np.uint64(16)) & np.uint64(1))) >> np.uint64(16)).astype(np.uint16)
    nan = (bits & np.uint64(0x7FFFFFFF)) > np.uint64(0x7F800000)
    out[nan] = 0x7FC0
    return out


def topk_positions(bits: np.ndarray, k: int = TOPK) -> np.ndarray:
    """Positions of the k largest magnitudes. For bfloat16, magnitude order equals the order of the low 15 bits."""
    magnitude = bits & 0x7FFF
    # Everything at least as large as the k-th value, in order of position. Sorting only these is much faster.
    if len(magnitude) > k:
        candidates = np.flatnonzero(magnitude >= np.partition(magnitude, len(magnitude) - k)[len(magnitude) - k])
    else:
        candidates = np.arange(len(magnitude))
    # A stable order makes ties deterministic: the lower position wins.
    return candidates[np.argsort(-magnitude[candidates].astype(np.int64), kind="stable")[:k]]


def injective_modulus(x: np.ndarray) -> int:
    for m in range(PRIME, MIN_MODULUS, -1):
        if len(set((x % m).tolist())) == len(x):
            return m
    raise ValueError("no injective modulus for these positions")


@lru_cache(maxsize=1)
def _inverses() -> np.ndarray:
    """Inverse of every element of the prime field, by Fermat's little theorem. The entry for 0 is 0."""
    base = np.arange(PRIME, dtype=np.int64)
    result = np.ones_like(base)
    e = PRIME - 2
    while e:
        if e & 1:
            result = result * base % PRIME
        base = base * base % PRIME
        e >>= 1
    return result


def interpolate(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Coefficients (constant term first) of the polynomial through the points, by Newton's divided differences."""
    x = x.astype(np.int64)
    n = len(x)
    dd = y.astype(np.int64) % PRIME
    inverse = _inverses()
    for k in range(1, n):
        dd[k:] = (dd[k:] - dd[k - 1 : -1]) % PRIME * inverse[(x[k:] - x[:-k]) % PRIME] % PRIME
    coeffs = np.zeros(n, dtype=np.int64)
    factor = np.zeros(n + 1, dtype=np.int64)
    factor[0] = 1
    for i in range(n):
        coeffs = (coeffs + dd[i] * factor[:n]) % PRIME
        shifted = np.zeros_like(factor)
        shifted[1:] = factor[:-1]
        factor = (shifted - x[i] * factor) % PRIME
    return coeffs


def evaluate(coeffs: np.ndarray, x: np.ndarray) -> np.ndarray:
    acc = np.zeros(len(x), dtype=np.int64)
    x = x.astype(np.int64)
    for c in coeffs[::-1]:
        acc = (acc * x + int(c)) % PRIME
    return acc


def select_chunk(hidden: np.ndarray, topk: int = TOPK) -> tuple[np.ndarray, np.ndarray]:
    """Steps 1 and 2: positions and raw patterns of the largest activations."""
    bits = to_bfloat16_bits(np.asarray(hidden)).reshape(-1)
    if len(bits) < topk:
        raise ValueError(f"a chunk needs at least {topk} activations, got {len(bits)}")
    pos = topk_positions(bits, topk)
    return pos, bits[pos]


def encode_chunk(pos: np.ndarray, values: np.ndarray) -> bytes:
    """Steps 3 to 5."""
    m = injective_modulus(pos)
    coeffs = interpolate(pos % m, values)
    return m.to_bytes(2, "big") + coeffs.astype(">u2").tobytes()


def build_chunk(hidden: np.ndarray, topk: int = TOPK) -> bytes:
    return encode_chunk(*select_chunk(hidden, topk))


def chunk_count(output_tokens: int) -> int:
    return -(-output_tokens // DECODE_BATCH)


def build_fingerprints(hidden: np.ndarray, topk: int = TOPK) -> bytes:
    """hidden: [generated tokens, hidden size]; row i is the state that produced token i."""
    if len(hidden) == 0:
        return b""
    bits = to_bfloat16_bits(np.asarray(hidden))
    return b"".join(build_chunk(bits[i : i + DECODE_BATCH], topk) for i in range(0, len(bits), DECODE_BATCH))


def select_fingerprints(bits: np.ndarray, topk: int = TOPK) -> bytes:
    """The part that needs the hidden states. It is short, so the GPU worker does only this and `encode_fingerprints` runs elsewhere."""
    parts = [select_chunk(bits[i : i + DECODE_BATCH], topk) for i in range(0, len(bits), DECODE_BATCH)]
    return b"".join(pos.astype("<i8").tobytes() + values.astype("<i8").tobytes() for pos, values in parts)


def encode_fingerprints(selected: bytes, topk: int = TOPK) -> bytes:
    data = np.frombuffer(selected, dtype="<i8").reshape(-1, 2, topk)
    return b"".join(encode_chunk(pos, values) for pos, values in data)


def split_chunks(data: bytes, topk: int = TOPK) -> list[bytes]:
    size = 2 + 2 * topk
    if len(data) % size:
        raise ValueError(f"fingerprint length {len(data)} is not a multiple of {size}")
    return [data[i : i + size] for i in range(0, len(data), size)]


def compare_chunk(hidden: np.ndarray, proof: bytes, topk: int = TOPK) -> tuple[int, float, float, int]:
    """Returns (exponent mismatches, mantissa error mean, mantissa error median, sign mismatches).

    The first three equal what the library's `verify_proofs_bytes` reports for the default modulus. The median is the
    middle element (upper one for an even count), as in the library's C++ path. A chunk that is not in canonical form
    counts as a total mismatch.
    """
    failed = (topk, NO_MATCH, NO_MATCH, topk)
    if len(proof) != 2 + 2 * topk:
        return failed
    m = int.from_bytes(proof[:2], "big")
    coeffs = np.frombuffer(proof[2:], dtype=">u2").astype(np.int64)
    if not MIN_MODULUS < m <= PRIME or (coeffs >= PRIME).any():
        return failed
    bits = to_bfloat16_bits(np.asarray(hidden)).reshape(-1)
    if len(bits) < topk:
        return failed
    pos = topk_positions(bits, topk)
    claimed = evaluate(coeffs, pos % m)
    actual = bits[pos].astype(np.int64)
    same_exp = (claimed & 0x7F80) == (actual & 0x7F80)
    sign_mismatches = int(((claimed ^ actual) & 0x8000).astype(bool).sum())
    if not same_exp.any():
        return topk, NO_MATCH, NO_MATCH, sign_mismatches
    err = np.sort(np.abs((claimed & 0x7F) - (actual & 0x7F))[same_exp])
    return int((~same_exp).sum()), float(err.mean()), float(err[len(err) // 2]), sign_mismatches
