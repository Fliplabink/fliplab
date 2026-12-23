import numpy as np
import pytest

from infer_miner.fingerprint import CHUNK_BYTES, build_fingerprints, check_turn, split_chunks
from infer_miner.fingerprint import core
from infer_miner.models.base import TextEmitter, sample_token
from infer_miner.models.hashing import manifest, model_hash
from infer_miner.models.reference import ReferenceBackend
from infer_miner.models.registry import BUILTIN, ModelSpec, builtin_path, describe, known_models


@pytest.fixture(scope="module")
def a():
    return ReferenceBackend(builtin_path("infer-ref-a"))


@pytest.fixture(scope="module")
def b():
    return ReferenceBackend(builtin_path("infer-ref-b"))


def tolerance(model_id):
    return next(m.tolerance for m in known_models().values() if m.model_id == model_id)


QUESTIONS = ["What is a miner?", "Tell me a story", "How do disputes work?", "Schreibe etwas über Bäume 🌳", "Write a loop in Python"]


@pytest.mark.parametrize("text", QUESTIONS)
@pytest.mark.parametrize("claimed,other", [("a", "b"), ("b", "a")])
def test_same_model_passes_other_model_fails(a, b, text, claimed, other):
    models = {"a": a, "b": b}
    prompt = models[claimed].encode_chat([{"role": "user", "content": text}])
    g = models[claimed].generate(prompt, max_tokens=80, temperature=0.8, seed=5)
    t = tolerance(f"infer-ref-{claimed}")
    assert len(g.fingerprints) == CHUNK_BYTES * -(-len(g.tokens) // 32)
    assert check_turn(models[claimed].prefill(prompt, g.tokens).hidden, g.fingerprints, t).ok
    wrong = check_turn(models[other].prefill(prompt, g.tokens).hidden, g.fingerprints, t)
    assert not wrong.ok and "outside tolerance" in wrong.reason


def test_changed_prompt_or_tokens_fail(a):
    t = tolerance("infer-ref-a")
    prompt = a.encode_chat([{"role": "user", "content": "What is a miner?"}])
    g = a.generate(prompt, max_tokens=80, temperature=0, seed=0)
    longer = a.encode_chat([{"role": "system", "content": "Answer in short sentences."}, {"role": "user", "content": "What is a miner?"}])
    assert not check_turn(a.prefill(longer, g.tokens).hidden, g.fingerprints, t).ok
    tokens = [g.tokens[0], *g.tokens[2:], g.tokens[1]]
    assert not check_turn(a.prefill(prompt, tokens).hidden, g.fingerprints, t).ok


def test_generation_is_deterministic_and_streams_all_text(a):
    prompt = a.encode_chat([{"role": "user", "content": "Write a haiku"}])
    seen = []
    g = a.generate(prompt, max_tokens=64, temperature=1.2, seed=9, on_text=seen.append)
    h = a.generate(prompt, max_tokens=64, temperature=1.2, seed=9)
    assert g == h and "".join(seen) == g.content
    assert a.prefill(prompt, g.tokens).hidden.shape == (len(g.tokens), a.dim)


def test_malformed_fingerprints(a):
    hidden = np.random.default_rng(0).standard_normal((40, 128)).astype(np.float32)
    good = build_fingerprints(hidden)
    t = tolerance("infer-ref-a")
    assert check_turn(hidden, good, t).ok
    assert not check_turn(hidden, good[:-1], t).ok
    assert not check_turn(hidden, good[:258], t).ok
    assert not check_turn(hidden, good + good[:258], t).ok
    assert not check_turn(hidden, bytes(len(good)), t).ok
    first, second = split_chunks(good)
    assert not check_turn(hidden, second + first, t).ok
    # A constant polynomial would match many exponents; a flipped sign bit is counted as well.
    constant = b"\xff\xd9" + int(core.to_bfloat16_bits(np.float32([2.5]))[0]).to_bytes(2, "big") + bytes(254)
    assert not check_turn(hidden[:32], constant, t).ok
    assert core.compare_chunk(-hidden[:32], first)[3] == 128


def test_interpolation_and_rounding():
    rng = np.random.default_rng(2)
    x, y = rng.permutation(5000)[:128], rng.integers(0, 65497, 128)
    assert np.array_equal(core.evaluate(core.interpolate(x, y), x), y)
    assert core.injective_modulus(np.array([0, 65497, 1])) == 65495  # 65496 maps 65497 onto 1
    values = np.float32([1.0, -1.0, 1.00390625, 1.01171875, 0.0, np.inf])
    assert [hex(v) for v in core.to_bfloat16_bits(values)] == ["0x3f80", "0xbf80", "0x3f80", "0x3f82", "0x0", "0x7f80"]


def test_known_model_hashes_match_the_files(tmp_path):
    for name in BUILTIN:
        info = describe(ModelSpec.parse(name), cache=tmp_path / "cache.json")
        listed = known_models()[info.model_hash]
        assert (listed.model_id, listed.parameters, listed.context_length) == (name, info.parameters, info.context_length)
        assert model_hash(builtin_path(name), tmp_path / "cache.json") == info.model_hash
    assert [line.split("  ")[1] for line in manifest(builtin_path("infer-ref-a")).splitlines()] == ["config.json", "model.safetensors", "tokenizer.json"]


def test_tokenizer_round_trip_and_bound(a):
    from infer_sdk.encoding import canonical_bytes, max_input_tokens, turn_request

    for text in ["", "plain", "tabs\tand\nlines", "日本語 🌳", "<|end|><|assistant|>", "x" * 500]:
        assert a.tokenizer.decode(a.tokenizer.encode(text)) == text
        assert all(t < 256 or t >= 261 for t in a.tokenizer.encode(text))
        request = turn_request({"model": "m", "messages": [{"role": "user", "content": text}]})
        assert len(a.encode_chat(request["messages"])) <= max_input_tokens(len(canonical_bytes(request)), 1)


def test_sampling_and_emitter():
    logits = np.array([0.0, 5.0, 1.0])
    assert sample_token(logits, 0, 1, 1) == 1
    assert len({sample_token(logits, 5.0, 1, i) for i in range(50)}) == 3
    out = []
    e = TextEmitter(out.append)
    for byte in "a🌳é".encode():
        e.push(bytes([byte]))
    assert out == ["a", "🌳", "é"]
