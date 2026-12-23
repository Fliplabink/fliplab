"""Trains one reference model. Needs torch (any CPU build); the node itself runs the result with NumPy only.

  python tools/train_reference.py --out src/infer_miner/weights/infer-ref-a --layers 3 --seed 1 --steps 2500
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "src")]

import reference_corpus as corpus  # noqa: E402
from infer_miner.models.reference import save_safetensors  # noqa: E402
from infer_miner.models.tokenizer import END, Tokenizer  # noqa: E402

DIM, HEADS, FFN, CONTEXT, SEQ = 128, 4, 512, 4096, 160


def rms(x, scale):
    return x / torch.sqrt((x * x).mean(-1, keepdim=True) + 1e-5) * scale


def rope(x):
    n, d = x.shape[-2], x.shape[-1]
    angle = torch.arange(n).float()[:, None] * 10000.0 ** (-torch.arange(0, d, 2).float() / d)[None]
    a, b = x[..., 0::2], x[..., 1::2]
    return torch.stack([a * angle.cos() - b * angle.sin(), a * angle.sin() + b * angle.cos()], -1).flatten(-2)


def forward(w, ids, layers):
    b, n = ids.shape
    x = w["emb"][ids]
    for i in range(layers):
        y = rms(x, w[f"{i}.n1"])
        q, k, v = ((y @ w[f"{i}.{t}"]).view(b, n, HEADS, -1).transpose(1, 2) for t in "qkv")
        y = F.scaled_dot_product_attention(rope(q), rope(k), v, is_causal=True)
        x = x + y.transpose(1, 2).reshape(b, n, -1) @ w[f"{i}.o"]
        x = x + F.silu(rms(x, w[f"{i}.n2"]) @ w[f"{i}.up"]) @ w[f"{i}.down"]
    return rms(x, w["nf"]) @ w["emb"].T


def batch(tok, rng, size):
    ids, mask = [], []
    for _ in range(size):
        row, m = [], []
        while len(row) <= SEQ:
            for msg in corpus.conversation(rng):
                part = tok.encode_chat([msg])[:-1]
                row += part
                learn = msg["role"] == "assistant"
                m += [False] + [learn] * (len(part) - 1)
        # Conversations start at different positions so that rotary positions beyond the first turn are trained too.
        ids.append(row[: SEQ + 1])
        mask.append(m[: SEQ + 1])
    return torch.tensor(ids), torch.tensor(mask)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--layers", type=int, required=True)
    p.add_argument("--seed", type=int, required=True)
    p.add_argument("--steps", type=int, default=2500)
    p.add_argument("--vocab", type=int, default=1024)
    a = p.parse_args()
    torch.manual_seed(a.seed)
    torch.set_num_threads(2)
    rng = random.Random(a.seed)
    tok = Tokenizer.train(corpus.plain_text(), a.vocab)
    w = {"emb": torch.randn(tok.vocab_size, DIM) * 0.05, "nf": torch.ones(DIM)}
    for i in range(a.layers):
        for t in "qkv":
            w[f"{i}.{t}"] = torch.randn(DIM, DIM) * DIM**-0.5
        w[f"{i}.o"] = torch.randn(DIM, DIM) * DIM**-0.5 * 0.3
        w[f"{i}.up"] = torch.randn(DIM, FFN) * DIM**-0.5
        w[f"{i}.down"] = torch.randn(FFN, DIM) * FFN**-0.5 * 0.3
        w[f"{i}.n1"], w[f"{i}.n2"] = torch.ones(DIM), torch.ones(DIM)
    params = [t.requires_grad_() for t in w.values()]
    opt = torch.optim.AdamW(params, lr=3e-3, betas=(0.9, 0.98), weight_decay=0.01)
    start = time.time()
    for step in range(a.steps):
        lr = 3e-3 * min(1.0, step / 100) * (1 - 0.97 * step / a.steps)
        for g in opt.param_groups:
            g["lr"] = lr
        ids, mask = batch(tok, rng, 24)
        logits = forward(w, ids[:, :-1], a.layers)
        loss = F.cross_entropy(logits[mask[:, 1:]], ids[:, 1:][mask[:, 1:]])
        opt.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        if step % 250 == 0 or step == a.steps - 1:
            print(f"step {step} loss {loss.item():.4f} {time.time() - start:.0f}s", flush=True)
    a.out.mkdir(parents=True, exist_ok=True)
    save_safetensors(a.out / "model.safetensors", {k: v.detach().numpy() for k, v in w.items()})
    tok.save(a.out / "tokenizer.json")
    cfg = {"architecture": "infer-reference/v1", "dim": DIM, "heads": HEADS, "layers": a.layers, "ffn": FFN, "vocab": tok.vocab_size, "context_length": CONTEXT, "end_token": END}
    (a.out / "config.json").write_text(json.dumps(cfg, indent=2) + "\n")


if __name__ == "__main__":
    main()
