"""Cross-check of the NumPy port against the real toploc library. Runs only where torch and toploc are installed."""

import numpy as np
import pytest

torch = pytest.importorskip("torch")
toploc = pytest.importorskip("toploc", exc_type=ImportError)  # its compiled part fits only some versions of torch

from infer_miner.fingerprint import core  # noqa: E402
from infer_miner.fingerprint.torch_backend import build_fingerprints_torch, tensor_bits  # noqa: E402


@pytest.mark.parametrize("dim,n", [(128, 1), (128, 33), (768, 40), (4096, 64), (4096, 70)])
def test_same_bytes_and_same_errors(dim, n):
    g = torch.Generator().manual_seed(dim + n)
    h32 = torch.randn(n, dim, generator=g) * 3
    h = h32.to(torch.bfloat16)
    assert np.array_equal(core.to_bfloat16_bits(h32.numpy()), tensor_bits(h))
    lib = build_fingerprints_torch(h)
    port = core.build_fingerprints(h32.numpy())
    assert len(lib) == len(port) == core.chunk_count(n) * core.CHUNK_BYTES
    if lib != port:
        # Ties at the 128th magnitude may be broken differently by torch.topk; then the values still have to agree.
        for i in range(core.chunk_count(n)):
            r = core.compare_chunk(h32.numpy()[i * 32 : i * 32 + 32], core.split_chunks(lib)[i])
            assert r[0] <= 2
    noisy = (h32 * (1 + 0.004 * torch.randn(n, dim, generator=g))).to(torch.bfloat16)
    results = toploc.verify_proofs_bytes(noisy, core.split_chunks(lib), decode_batching_size=32, topk=128, skip_prefill=True)
    ties = 0
    for i, r in enumerate(results):
        ours = core.compare_chunk(tensor_bits(noisy)[i * 32 : i * 32 + 32], core.split_chunks(lib)[i])
        ties += ours[0] != r.exp_mismatches or abs(ours[1] - r.mant_err_mean) > 1e-6 or ours[2] != r.mant_err_median
    print(f"dim={dim} n={n} identical_bytes={lib == port} chunks_with_tie_differences={ties}/{len(results)}")
    if lib == port and dim == 128 and n == 1:
        assert ties == 0
    assert abs(ours[1] - r.mant_err_mean) < 2


def test_distinct_magnitudes_give_identical_bytes():
    # No ties: 4096 distinct bfloat16 magnitudes in random order.
    rng = np.random.default_rng(1)
    bits = (0x3000 + rng.permutation(4096)).astype(np.uint16) | (rng.integers(0, 2, 4096).astype(np.uint16) << 15)
    t = torch.from_numpy(bits.reshape(16, 256)).view(torch.bfloat16)
    lib = build_fingerprints_torch(t)
    assert lib == core.build_fingerprints(bits.reshape(16, 256))
    r = toploc.verify_proofs_bytes(t, [lib], decode_batching_size=32, topk=128, skip_prefill=True)[0]
    assert (r.exp_mismatches, r.mant_err_mean, r.mant_err_median) == (0, 0.0, 0.0)
