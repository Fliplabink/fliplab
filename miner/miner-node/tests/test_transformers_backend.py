"""Real transformers model with random weights, built locally. Runs only where torch and transformers are installed."""

import json

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("transformers")

from infer_miner.fingerprint import Tolerance, check_turn  # noqa: E402
from infer_miner.models.hashing import count_parameters, model_hash  # noqa: E402
from infer_miner.models.transformers_backend import TransformersBackend, restore_message  # noqa: E402

TEMPLATE = "{% for m in messages %}<{{ m['role'] }}>{{ m['content'] }}\n{% endfor %}{% if add_generation_prompt %}<assistant>{% endif %}"


def make_model(path, seed):
    from tokenizers import Tokenizer, decoders, models, pre_tokenizers
    from transformers import LlamaConfig, LlamaForCausalLM, PreTrainedTokenizerFast

    vocab = {c: i for i, c in enumerate(sorted(pre_tokenizers.ByteLevel.alphabet()))}
    vocab["</s>"] = len(vocab)
    t = Tokenizer(models.BPE(vocab=vocab, merges=[]))
    t.pre_tokenizer, t.decoder = pre_tokenizers.ByteLevel(add_prefix_space=False), decoders.ByteLevel()
    PreTrainedTokenizerFast(tokenizer_object=t, eos_token="</s>", chat_template=TEMPLATE).save_pretrained(path)
    torch.manual_seed(seed)
    cfg = LlamaConfig(vocab_size=len(vocab), hidden_size=192, intermediate_size=384, num_hidden_layers=2, num_attention_heads=4, max_position_embeddings=512, eos_token_id=vocab["</s>"])
    LlamaForCausalLM(cfg).save_pretrained(path)
    return path


@pytest.fixture(scope="module")
def models(tmp_path_factory):
    root = tmp_path_factory.mktemp("models")
    return make_model(root / "a", 1), make_model(root / "b", 2)


def test_generate_then_prefill(models):
    a, b = TransformersBackend(models[0], device="cpu"), TransformersBackend(models[1], device="cpu")
    prompt = a.encode_chat([{"role": "user", "content": "héllo"}])
    seen = []
    g = a.generate(prompt, max_tokens=40, temperature=0.8, seed=3, on_text=seen.append)
    assert len(g.fingerprints) == 258 * -(-len(g.tokens) // 32)
    assert "".join(seen) == g.content == a.decode(g.tokens)
    tolerance = Tolerance(8, 4, 4)
    same = check_turn(a.prefill(prompt, g.tokens).hidden, g.fingerprints, tolerance)
    other = check_turn(b.prefill(prompt, g.tokens).hidden, g.fingerprints, tolerance)
    print(same.reason, "|", other.reason)
    assert same.ok and not other.ok
    assert a.parameters == count_parameters(models[0]) == sum(p.numel() for p in a.model.parameters())
    assert model_hash(models[0]) != model_hash(models[1])
    again = a.generate(prompt, max_tokens=40, temperature=0.8, seed=3)
    assert again.tokens == g.tokens


def test_restores_tool_messages():
    fields = {"content": "", "tool_calls": [{"id": "1", "type": "function", "function": {"name": "f", "arguments": '{"x":1}'}}]}
    m = restore_message({"role": "assistant", "content": json.dumps(fields)})
    assert m["tool_calls"][0]["function"]["arguments"] == {"x": 1}
    assert restore_message({"role": "user", "content": '{"a":1}'}) == {"role": "user", "content": '{"a":1}'}
