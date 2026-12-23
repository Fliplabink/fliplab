"""The real vLLM engine with a random model. Runs only where vLLM is installed, on a GPU or with vLLM's CPU build."""

import multiprocessing

import pytest

pytest.importorskip("vllm")
pytest.importorskip("torch")

from infer_miner.fingerprint import Tolerance, check_turn  # noqa: E402
from infer_miner.models.vllm_backend import VllmBackend  # noqa: E402
from test_transformers_backend import make_model  # noqa: E402

TOLERANCE = Tolerance(8, 4, 4)


@pytest.fixture(scope="module")
def models(tmp_path_factory):
    root = tmp_path_factory.mktemp("models")
    return make_model(root / "a", 1), make_model(root / "b", 2)


def test_engines_one_after_the_other(models):
    a = VllmBackend(models[0], tool_parser="hermes")
    try:
        prompt = a.encode_chat([{"role": "user", "content": "héllo"}])
        seen: list[str] = []
        g = a.generate(prompt, max_tokens=70, temperature=0.8, seed=3, on_text=seen.append)
        assert len(g.fingerprints) == 258 * -(-len(g.tokens) // 32)
        assert "".join(seen) == g.content == a.decode(g.tokens)
        for _ in range(2):  # the second time the prompt is in the prefix cache
            again = a.generate(prompt, max_tokens=70, temperature=0.8, seed=3)
            assert again.tokens == g.tokens
            pre = a.prefill(prompt, again.tokens)
            assert len(pre.hidden) == len(again.tokens)
            assert check_turn(pre.hidden, again.fingerprints, TOLERANCE).ok
        tools = '[{"type":"function","function":{"name":"add","parameters":{"type":"object","properties":{"x":{"type":"integer"}}}}}]'
        text = '<tool_call>\n{"name": "add", "arguments": {"x": 1}}\n</tool_call>'
        _, calls = a._parse_tools(a.tokenizer.encode(text, add_special_tokens=False), tools)
        assert [(c["function"]["name"], c["function"]["arguments"]) for c in calls] == [("add", '{"x": 1}')]
    finally:
        a.close()
    a.close()  # harmless
    assert not multiprocessing.active_children()
    b = VllmBackend(models[1])
    try:
        assert not check_turn(b.prefill(prompt, g.tokens).hidden, g.fingerprints, TOLERANCE).ok
    finally:
        b.close()


def test_answers_made_together_have_their_own_fingerprints(models):
    from concurrent.futures import ThreadPoolExecutor

    a = VllmBackend(models[0], engine_options={"max_num_seqs": 6})
    try:
        def one(i):
            prompt = a.encode_chat([{"role": "user", "content": "x" * (1 + 7 * i)}])
            return prompt, a.generate(prompt, max_tokens=20 + 9 * i, temperature=0.8, seed=i)

        with ThreadPoolExecutor(12) as pool:
            turns = list(pool.map(one, range(12)))
        for prompt, g in turns:
            assert check_turn(a.prefill(prompt, g.tokens).hidden, g.fingerprints, TOLERANCE).ok
        (prompt, g), (_, other) = turns[3], turns[4]
        assert not check_turn(a.prefill(prompt, g.tokens).hidden, other.fingerprints[: len(g.fingerprints)], TOLERANCE).ok
        with pytest.raises(Exception):  # an answer that fails leaves nothing behind
            a._await(a._recorded(prompt, len(prompt), None, None, "infer_finish"))
        assert a.generate(prompt, max_tokens=20, temperature=0.8, seed=3).tokens == a.generate(prompt, max_tokens=20, temperature=0.8, seed=3).tokens
    finally:
        a.close()
    with pytest.raises(RuntimeError, match="closed"):
        a.generate([1], max_tokens=1, temperature=0, seed=0)


def test_refuses_options_that_break_the_fingerprints(models):
    with pytest.raises(ValueError):
        VllmBackend(models[0], engine_options={"speculative_config": {}})
