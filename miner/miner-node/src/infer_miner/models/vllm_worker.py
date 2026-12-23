"""Runs inside vLLM's worker process: collects final hidden states and turns them into fingerprints.

vLLM adds this class to its worker through the documented `worker_extension_cls` option, which makes the methods
callable with `collective_rpc`. The rows are read between the forward pass and the sampling of the next token, where the
model runner keeps the hidden states of the step (after the final norm) next to the batch they belong to. That place is
the same whether the step ran in Python or replayed a CUDA graph.

A row is identified by its request and its position in the sequence, so any number of turns can run together.
Recomputed positions (preemption, chunked prefill) overwrite the earlier row. Asynchronous scheduling may run a step
past the end of a turn; those rows are ignored.
"""

from __future__ import annotations


class _Turn:
    def __init__(self, first: int):
        self.first = first  # position whose hidden state produced the first output token
        self.rows: dict = {}  # position -> (rows of one step in main memory, index)
        self.ready = None  # event after which the last copy has arrived


def _to_main_memory(rows):
    """Copies without waiting for the GPU. Returns the copy and the event that marks its arrival."""
    import torch

    rows = rows.detach().to(torch.bfloat16)
    if rows.device.type != "cuda":
        return rows.to("cpu", copy=True), None
    copy = torch.empty(rows.shape, dtype=rows.dtype, pin_memory=True)
    copy.copy_(rows, non_blocking=True)
    event = torch.cuda.Event()
    event.record()
    return copy, event


class FingerprintExtension:
    def infer_install(self) -> bool:
        self._infer_turns = {}
        runner = self.model_runner
        sample = runner.sample_tokens

        def sample_tokens(grammar_output):
            if self._infer_turns and runner.execute_model_state is not None:
                self._infer_collect(runner.execute_model_state)
            return sample(grammar_output)

        runner.sample_tokens = sample_tokens
        return True

    def _infer_collect(self, state) -> None:
        import torch

        batch, hidden = state.input_batch, state.hidden_states
        if hidden is None:  # a pipeline stage without the last layer
            return
        found, wanted, row = [], [], 0
        for name, count, computed in zip(batch.req_ids, batch.num_scheduled_tokens.tolist(), batch.num_computed_tokens_np.tolist()):
            turn = self._infer_turns.get(name.partition("-")[0])  # vLLM appends "-" and random characters to the id it was given
            if turn is not None:
                for position in range(max(turn.first, computed), computed + count):
                    found.append((turn, position))
                    wanted.append(row + position - computed)
            row += count
        if not wanted:
            return
        if wanted[-1] - wanted[0] == len(wanted) - 1:
            rows = hidden[wanted[0] : wanted[-1] + 1]
        else:
            rows = hidden[torch.tensor(wanted, device=hidden.device)]
        # Kept in main memory: vLLM gives nearly all GPU memory to its cache and does not know about these rows.
        rows, event = _to_main_memory(rows)
        for i, (turn, position) in enumerate(found):
            turn.rows[position] = (rows, i)
            turn.ready = event

    def infer_begin(self, turn_id: str, prompt_tokens: int) -> None:
        self._infer_turns[turn_id] = _Turn(prompt_tokens - 1)

    def infer_drop(self, turn_id: str) -> None:
        self._infer_turns.pop(turn_id, None)

    def _infer_take(self, turn_id: str, output_tokens: int):
        """The rows of the turn in order. None on pipeline stages that do not hold the last layer."""
        import torch

        turn = self._infer_turns.pop(turn_id)
        if not turn.rows:
            return None
        wanted = range(turn.first, turn.first + output_tokens)
        missing = sum(i not in turn.rows for i in wanted)
        if missing:
            raise RuntimeError(f"no hidden state for {missing} of {output_tokens} generated tokens")
        if turn.ready is not None:
            turn.ready.synchronize()
        return torch.stack([rows[i] for rows, i in map(turn.rows.__getitem__, wanted)])

    def infer_finish(self, turn_id: str, output_tokens: int):
        """What the fingerprints of the turn are made of. The other turns wait while this runs, so the node does the rest."""
        from infer_miner.fingerprint.core import select_fingerprints
        from infer_miner.fingerprint.torch_backend import tensor_bits

        rows = self._infer_take(turn_id, output_tokens)
        return None if rows is None else select_fingerprints(tensor_bits(rows))

    def infer_finish_hidden(self, turn_id: str, output_tokens: int):
        """Raw bfloat16 rows as (bytes, hidden size), for the auditor's comparison."""
        from infer_miner.fingerprint.torch_backend import tensor_bits

        rows = self._infer_take(turn_id, output_tokens)
        if rows is None:
            return None
        bits = tensor_bits(rows)
        return bits.tobytes(), bits.shape[1]
