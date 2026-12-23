"""Protocol encodings (packages/protocol/SPEC.md). Same functions as the TypeScript package @infer/protocol."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import sys
from dataclasses import dataclass, replace
from decimal import Decimal
from typing import Any, Iterable, Mapping, Sequence

_recursion_limit = sys.getrecursionlimit()
from eth_abi import encode as abi_encode  # noqa: E402
from eth_abi.exceptions import EncodingError  # noqa: E402
from eth_account import Account  # noqa: E402
from eth_account.messages import SignableMessage, encode_typed_data  # noqa: E402
from eth_utils import keccak as _keccak  # noqa: E402
from eth_utils import to_checksum_address  # noqa: E402

# py_ecc, a dependency of eth_account, raises the limit to 100,000 on import. Deep recursion then ends the process with a
# stack overflow instead of a RecursionError, so the value from before the import is put back.
sys.setrecursionlimit(_recursion_limit)

ZERO_HASH = "0x" + "00" * 32
ZERO_ADDRESS = "0x" + "00" * 20
MAX_SAFE_INTEGER = 2**53 - 1
MAX_UINT256 = 2**256 - 1
#: JSON from other parties may nest this deep. Nothing in the protocol comes close.
MAX_JSON_DEPTH = 64


# --- bytes -----------------------------------------------------------------------------------------------------------
def to_bytes(x: bytes | bytearray | str) -> bytes:
    """Raw bytes from bytes or 0x-hex text."""
    if isinstance(x, (bytes, bytearray)):
        return bytes(x)
    if not isinstance(x, str) or not re.fullmatch(r"0x(?:[0-9a-fA-F]{2})*", x):
        raise ValueError("expected bytes or 0x-prefixed hex")
    return bytes.fromhex(x[2:])


def to_hex(x: bytes | bytearray | str) -> str:
    return "0x" + to_bytes(x).hex()


def bytes32(x: bytes | str) -> bytes:
    b = to_bytes(x)
    if len(b) != 32:
        raise ValueError("expected 32 bytes")
    return b


def _address(x: str) -> str:
    if len(to_bytes(x)) != 20:
        raise ValueError("expected an address")
    return x.lower()


def keccak(data: bytes | str) -> str:
    return to_hex(_keccak(to_bytes(data)))


def sha256_hex(data: bytes | str) -> str:
    return "0x" + hashlib.sha256(to_bytes(data)).hexdigest()


def parse_uint(x: Any, field: str = "value") -> int:
    if isinstance(x, bool):
        raise ValueError(f"{field} must be an unsigned integer")
    if isinstance(x, int) and x >= 0:
        return x
    if isinstance(x, str) and re.fullmatch(r"[0-9]{1,78}", x):
        return int(x)
    raise ValueError(f"{field} must be an unsigned integer")


# --- untrusted JSON ----------------------------------------------------------------------------------------------------
_BRACKETS_ONLY = bytes.maketrans(b"{}", b"[]"), bytes(b for b in range(256) if b not in b'"[]{}')


def loads_json(data: bytes | bytearray | str, max_depth: int = MAX_JSON_DEPTH) -> Any:
    """json.loads for text from other parties: UTF-8 only, ValueError when it nests deeper than `max_depth`.
    The depth is measured without recursion, before the parser runs."""
    text = data if isinstance(data, str) else bytes(data).decode("utf-8")
    raw = re.sub(rb"\\.", b"", text.encode("utf-8", "surrogatepass"), flags=re.DOTALL)
    rest = re.sub(rb'"[^"]*"', b"", raw.translate(*_BRACKETS_ONLY))
    # Each pass takes away the innermost level. Whatever is left is too deep or has unmatched brackets.
    for _ in range(max_depth):
        if not rest:
            break
        rest = rest.replace(b"[]", b"")
    if rest:
        raise ValueError(f"not JSON, or nested deeper than {max_depth} levels")
    return json.loads(text)


# --- canonical JSON (section 6) ----------------------------------------------------------------------------------------
_ESCAPE = re.compile('[\x00-\x1f"\\\\\ud800-\udfff]')
_SHORT = {"\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\"}


def _json_string(s: str) -> str:
    if any("\ud800" <= c <= "\udfff" for c in s):
        # Join surrogate pairs; lone surrogates stay and are escaped, as JSON.stringify does.
        s = s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    return '"' + _ESCAPE.sub(lambda m: _SHORT.get(m[0]) or f"\\u{ord(m[0]):04x}", s) + '"'


class _Omit:
    def __repr__(self) -> str:
        return "OMIT"


#: Marks a dictionary value as absent (the counterpart of `undefined`). None is JSON null.
OMIT = _Omit()


def canonical_json(value: Any) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            raise ValueError(f"canonical JSON allows safe integers only, got {value}")
        return str(int(value))
    if isinstance(value, Mapping):
        items = [(k, v) for k, v in value.items() if v is not OMIT]
        if not all(isinstance(k, str) for k, _ in items):
            raise TypeError("canonical JSON keys must be strings")
        items.sort(key=lambda kv: kv[0])
        return "{" + ",".join(f"{_json_string(k)}:{canonical_json(v)}" for k, v in items) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    raise TypeError(f"canonical JSON cannot carry {type(value).__name__}")


def canonical_bytes(value: Any) -> bytes:
    return canonical_json(value).encode("utf-8")


def canonical_hash(value: Any) -> str:
    return keccak(canonical_bytes(value))


def decimal_string(n: float | int) -> str:
    """Shortest round-trip decimal text without an exponent."""
    if isinstance(n, int):
        return str(n)
    if n != n or n in (float("inf"), float("-inf")):
        raise ValueError("number must be finite")
    return _strip(format(Decimal(repr(n)), "f"))


def _strip(text: str) -> str:
    neg = text.startswith("-")
    whole, _, frac = text.lstrip("-").partition(".")
    whole = whole.lstrip("0") or "0"
    frac = frac.rstrip("0")
    body = f"{whole}.{frac}" if frac else whole
    return f"-{body}" if neg and body != "0" else body


def to_wire(value: Any) -> Any:
    """Make an OpenAI-style request signable: floats that are not integers become decimal strings."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value if abs(value) <= MAX_SAFE_INTEGER else str(value)
    if isinstance(value, float):
        if value.is_integer() and abs(value) <= MAX_SAFE_INTEGER:
            return int(value)
        return decimal_string(value)
    if isinstance(value, Mapping):
        return {k: to_wire(v) for k, v in value.items() if v is not OMIT}
    if isinstance(value, (list, tuple)):
        return [to_wire(v) for v in value]
    raise TypeError(f"cannot send {type(value).__name__}")


# --- Merkle (section 2) ------------------------------------------------------------------------------------------------
def leaf_node(leaf: bytes | str) -> bytes:
    return _keccak(bytes32(leaf))


def hash_pair(a: bytes, b: bytes) -> bytes:
    return _keccak(a + b if a < b else b + a)


def _layers(leaves: Sequence[bytes | str]) -> list[list[bytes]]:
    out = [[leaf_node(x) for x in leaves]]
    while len(out[-1]) > 1:
        cur = out[-1]
        out.append([hash_pair(cur[i], cur[i + 1]) if i + 1 < len(cur) else cur[i] for i in range(0, len(cur), 2)])
    return out


def merkle_root(leaves: Sequence[bytes | str]) -> str:
    return to_hex(_layers(leaves)[-1][0]) if leaves else ZERO_HASH


def merkle_proof(leaves: Sequence[bytes | str], index: int) -> list[str]:
    if not 0 <= index < len(leaves):
        raise IndexError("leaf index out of range")
    proof = []
    for layer in _layers(leaves)[:-1]:
        sibling = index ^ 1
        if sibling < len(layer):
            proof.append(to_hex(layer[sibling]))
        index >>= 1
    return proof


def verify_merkle_proof(root: str, leaf: str, proof: Iterable[str]) -> bool:
    node = leaf_node(leaf)
    for p in proof:
        node = hash_pair(node, bytes32(p))
    return node == bytes32(root)


# --- structs -------------------------------------------------------------------------------------------------------------
@dataclass(frozen=True)
class TranscriptEntry:
    session_id: str
    turn_index: int
    request_hash: str
    response_hash: str
    fingerprint_hash: str
    input_tokens: int
    output_tokens: int
    cumulative_amount: int
    miner: str
    agent: str

    def as_tuple(self) -> tuple:
        """Value order for contract calls."""
        return (
            bytes32(self.session_id), self.turn_index, bytes32(self.request_hash), bytes32(self.response_hash),
            bytes32(self.fingerprint_hash), self.input_tokens, self.output_tokens, self.cumulative_amount,
            to_checksum_address(self.miner), to_checksum_address(self.agent),
        )

    def leaf(self) -> str:
        return transcript_leaf(self)

    def to_json(self) -> dict[str, Any]:
        return {
            "sessionId": self.session_id, "turnIndex": self.turn_index, "requestHash": self.request_hash,
            "responseHash": self.response_hash, "fingerprintHash": self.fingerprint_hash, "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens, "cumulativeAmount": str(self.cumulative_amount), "miner": self.miner, "agent": self.agent,
        }

    @classmethod
    def from_json(cls, o: Mapping[str, Any]) -> TranscriptEntry:
        return cls(
            to_hex(bytes32(o["sessionId"])), parse_uint(o["turnIndex"]), to_hex(bytes32(o["requestHash"])),
            to_hex(bytes32(o["responseHash"])), to_hex(bytes32(o["fingerprintHash"])), parse_uint(o["inputTokens"]),
            parse_uint(o["outputTokens"]), parse_uint(o["cumulativeAmount"]), _address(o["miner"]), _address(o["agent"]),
        )


@dataclass(frozen=True)
class ChannelState:
    channel_id: str
    nonce: int
    cumulative_amount: int
    transcript_root: str
    turn_count: int

    def as_tuple(self) -> tuple:
        return (bytes32(self.channel_id), self.nonce, self.cumulative_amount, bytes32(self.transcript_root), self.turn_count)

    def to_json(self) -> dict[str, Any]:
        return {
            "channelId": self.channel_id, "nonce": str(self.nonce), "cumulativeAmount": str(self.cumulative_amount),
            "transcriptRoot": self.transcript_root, "turnCount": self.turn_count,
        }

    @classmethod
    def from_json(cls, o: Mapping[str, Any]) -> ChannelState:
        return cls(to_hex(bytes32(o["channelId"])), parse_uint(o["nonce"]), parse_uint(o["cumulativeAmount"]), to_hex(bytes32(o["transcriptRoot"])), parse_uint(o["turnCount"]))


@dataclass(frozen=True)
class WorkResult:
    transcript_root: str
    fingerprint_commitment: str
    evidence_hash: str
    turns: int
    input_tokens: int
    output_tokens: int
    flops_used: int

    def as_tuple(self) -> tuple:
        return (
            bytes32(self.transcript_root), bytes32(self.fingerprint_commitment), bytes32(self.evidence_hash),
            self.turns, self.input_tokens, self.output_tokens, self.flops_used,
        )

    def with_evidence(self, evidence_hash: str) -> WorkResult:
        return replace(self, evidence_hash=evidence_hash)

    def to_json(self) -> dict[str, Any]:
        return {
            "transcriptRoot": self.transcript_root, "fingerprintCommitment": self.fingerprint_commitment, "evidenceHash": self.evidence_hash,
            "turns": self.turns, "inputTokens": self.input_tokens, "outputTokens": self.output_tokens, "flopsUsed": str(self.flops_used),
        }

    @classmethod
    def from_json(cls, o: Mapping[str, Any]) -> WorkResult:
        return cls(
            to_hex(bytes32(o["transcriptRoot"])), to_hex(bytes32(o["fingerprintCommitment"])), to_hex(bytes32(o["evidenceHash"])),
            parse_uint(o["turns"]), parse_uint(o["inputTokens"]), parse_uint(o["outputTokens"]), parse_uint(o["flopsUsed"]),
        )


@dataclass(frozen=True)
class VerdictData:
    dispute_id: str
    work_id: str
    turn_index: int
    verdict: int
    round: int
    evidence_hash: str
    reason_hash: str


# --- transcript (section 3) ----------------------------------------------------------------------------------------------
def transcript_leaf(e: TranscriptEntry) -> str:
    return to_hex(_keccak(abi_encode(
        ["bytes32", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "uint256", "uint256", "address", "address"], list(e.as_tuple()),
    )))


def transcript_root(leaves: Sequence[str]) -> str:
    return merkle_root(leaves)


def fingerprint_commitment(fingerprint_hashes: Sequence[str]) -> str:
    return merkle_root(fingerprint_hashes)


def prefix_root(leaves: Sequence[str], mid: int) -> str:
    if not 0 <= mid <= len(leaves):
        raise IndexError("midpoint out of range")
    return merkle_root(leaves[:mid])


FINGERPRINT_CHUNK_BYTES = 258
FINGERPRINT_CHUNK_TOKENS = 32


def fingerprint_hash(data: bytes) -> str:
    return keccak(data)


def work_id(chain_id: int, contract: str, agent: str, nonce: int) -> str:
    return to_hex(_keccak(abi_encode(["uint256", "address", "address", "uint256"], [chain_id, contract, agent, nonce])))


def audit_dispute_id(work: str, turn_index: int) -> str:
    return to_hex(_keccak(abi_encode(["string", "bytes32", "uint32"], ["audit", bytes32(work), turn_index])))


def work_result_hash(r: WorkResult) -> str:
    return to_hex(_keccak(abi_encode(["(bytes32,bytes32,bytes32,uint32,uint64,uint64,uint256)"], [r.as_tuple()])))


def hash_file_manifest(files: Mapping[str, str | bytes]) -> str:
    """Model hash (section 5) from {relative path: sha256 of the file}."""
    lines = "".join(f"{to_bytes(h if not isinstance(h, str) or h.startswith('0x') else '0x' + h).hex()}  {p}\n" for p, h in sorted(files.items()))
    return sha256_hex(lines.encode("utf-8"))


# --- turn objects (section 7) ----------------------------------------------------------------------------------------------
TURN_DEFAULTS = {"max_tokens": 1024, "seed": 0, "temperature": "0"}


def normal_decimal(x: Any) -> str:
    if isinstance(x, (int, float)) and not isinstance(x, bool):
        return decimal_string(x)
    if isinstance(x, str) and re.fullmatch(r"-?[0-9]{1,20}(\.[0-9]{1,20})?", x):
        return _strip(x)
    raise ValueError("expected a decimal number")


def _flat_text(c: Any) -> str | None:
    if c is None or c is OMIT:
        return ""
    if isinstance(c, str):
        return c
    if isinstance(c, list) and all(isinstance(p, Mapping) and p.get("type") == "text" and isinstance(p.get("text"), str) for p in c):
        return "".join(p["text"] for p in c)
    return None


def canonical_message(m: Mapping[str, Any]) -> dict[str, str]:
    """Reduce a chat message to {role, content}. Messages with tool calls, names or images keep every field:
    `content` is then the canonical JSON text of the message without `role`."""
    role = m.get("role")
    if not isinstance(role, str):
        raise ValueError("message role must be a string")
    kept = {k: v for k, v in m.items() if k not in ("role", "content") and v is not None and v is not OMIT}
    text = _flat_text(m.get("content"))
    if not kept and text is not None:
        return {"role": role, "content": text}
    kept["content"] = text if text is not None else m["content"]
    return {"role": role, "content": canonical_json(kept)}


def _int(x: Any, field: str) -> int:
    if isinstance(x, bool) or not isinstance(x, int) or abs(x) > MAX_SAFE_INTEGER:
        raise ValueError(f"{field} must be an integer")
    return x


def _first(*values: Any) -> Any:
    return next((v for v in values if v is not None), None)


def turn_request(req: Mapping[str, Any]) -> dict[str, Any]:
    """Canonical section 7 request from an OpenAI-style chat request."""
    if not isinstance(req.get("messages"), list):
        raise ValueError("messages must be a list")
    if not isinstance(req.get("model"), str):
        raise ValueError("model must be a string")
    out: dict[str, Any] = {
        "messages": [canonical_message(m) for m in req["messages"]],
        "model": req["model"],
        "max_tokens": _int(_first(req.get("max_tokens"), req.get("max_completion_tokens"), TURN_DEFAULTS["max_tokens"]), "max_tokens"),
        "seed": _int(_first(req.get("seed"), TURN_DEFAULTS["seed"]), "seed"),
        "temperature": normal_decimal(_first(req.get("temperature"), TURN_DEFAULTS["temperature"])),
    }
    if isinstance(req.get("tools"), list) and req["tools"]:
        out["tools"] = canonical_json(req["tools"])
    return out


def canonical_tool_call(c: Mapping[str, Any]) -> dict[str, Any]:
    """Keeps id, type and function, so a streamed call (which also has `index`) hashes like a complete one."""
    fn = c.get("function")
    if not isinstance(c.get("id"), str) or not isinstance(fn, Mapping) or not isinstance(fn.get("name"), str):
        raise ValueError("tool call needs an id and a function name")
    args = fn.get("arguments")
    return {"id": c["id"], "type": "function", "function": {"name": fn["name"], "arguments": args if isinstance(args, str) else canonical_json(args or {})}}


def turn_response(content: str | None, finish_reason: str, tokens: Sequence[int], tool_calls: Sequence[Any] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"content": content or "", "finish_reason": finish_reason, "tokens": [int(t) for t in tokens]}
    if tool_calls:
        out["tool_calls"] = canonical_json([canonical_tool_call(c) for c in tool_calls])
    return out


def request_hash(turn_req: Mapping[str, Any]) -> str:
    return canonical_hash(turn_req)


def response_hash(turn_resp: Mapping[str, Any]) -> str:
    return canonical_hash(turn_resp)


# --- evidence (section 8) ----------------------------------------------------------------------------------------------------
EVIDENCE_VERSION = "infer/evidence/v1"


def build_evidence(*, work_id: str, model_hash: str, model_id: str, miner: str, agent: str, turns: Sequence[Mapping[str, Any]]) -> tuple[dict[str, Any], bytes, str]:
    """Returns (bundle, bytes, sha256 hash). `fingerprints` may be raw bytes, `cumulativeAmount` may be int."""
    bundle = {
        "v": EVIDENCE_VERSION, "workId": to_hex(bytes32(work_id)), "modelHash": to_hex(bytes32(model_hash)), "modelId": model_id,
        "miner": _address(miner), "agent": _address(agent),
        "turns": [
            {
                **t,
                "fingerprints": t["fingerprints"] if isinstance(t["fingerprints"], str) else base64.b64encode(t["fingerprints"]).decode(),
                "cumulativeAmount": str(t["cumulativeAmount"]),
            }
            for t in turns
        ],
    }
    data = canonical_bytes(bundle)
    parse_evidence(data)
    return bundle, data, sha256_hex(data)


def _fail(msg: str) -> None:
    raise ValueError(f"invalid evidence: {msg}")


def _keys(o: Any, need: set[str], optional: set[str], what: str) -> Mapping[str, Any]:
    if not isinstance(o, Mapping):
        _fail(f"{what} must be an object")
    extra, missing = set(o) - need - optional, need - set(o)
    if extra or missing:
        _fail(f"{what} has unexpected or missing keys: {sorted(extra | missing)}")
    return o


def _count(x: Any) -> bool:
    return isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= MAX_SAFE_INTEGER


def _b64(text: str) -> bytes:
    try:
        data = base64.b64decode(text, validate=True)
    except binascii.Error as e:
        raise ValueError("invalid base64") from e
    return data


def parse_evidence(data: bytes) -> dict[str, Any]:
    """Strict parse; the bytes must already be canonical."""
    try:
        text = data.decode("utf-8")
        o = loads_json(text)
    except ValueError as e:
        raise ValueError("invalid evidence: not JSON") from e
    _keys(o, {"v", "workId", "modelHash", "modelId", "miner", "agent", "turns"}, set(), "bundle")
    if o["v"] != EVIDENCE_VERSION:
        _fail("unknown version")
    for k, size in (("workId", 64), ("modelHash", 64), ("miner", 40), ("agent", 40)):
        if not isinstance(o[k], str) or not re.fullmatch(r"0x[0-9a-f]{%d}" % size, o[k]):
            _fail(f"bad {k}")
    if not isinstance(o["modelId"], str) or not isinstance(o["turns"], list):
        _fail("bad modelId or turns")
    for i, t in enumerate(o["turns"]):
        _keys(t, {"turnIndex", "request", "response", "promptTokens", "fingerprints", "inputTokens", "outputTokens", "cumulativeAmount"}, set(), f"turn {i}")
        if t["turnIndex"] != i or not _count(t["turnIndex"]):
            _fail(f"turn {i} is out of order")
        q = _keys(t["request"], {"messages", "model", "max_tokens", "seed", "temperature"}, {"tools"}, "request")
        r = _keys(t["response"], {"content", "finish_reason", "tokens"}, {"tool_calls"}, "response")
        if not isinstance(q["messages"], list) or not _count(q["max_tokens"]) or isinstance(q["seed"], bool) or not isinstance(q["seed"], int):
            _fail("bad request")
        for m in q["messages"]:
            _keys(m, {"role", "content"}, set(), "message")
            if not isinstance(m["role"], str) or not isinstance(m["content"], str):
                _fail("bad message")
        texts = [q["model"], q["temperature"], q.get("tools", ""), r["content"], r["finish_reason"], r.get("tool_calls", ""), t["fingerprints"]]
        if not all(isinstance(x, str) for x in texts):
            _fail("bad text field")
        for lst in (r["tokens"], t["promptTokens"]):
            if not isinstance(lst, list) or not all(_count(x) for x in lst):
                _fail("bad token list")
        if not _count(t["inputTokens"]) or not _count(t["outputTokens"]):
            _fail("bad token count")
        if not isinstance(t["cumulativeAmount"], str) or not re.fullmatch(r"0|[1-9][0-9]{0,77}", t["cumulativeAmount"]):
            _fail("cumulativeAmount must be a decimal string")
        if int(t["cumulativeAmount"]) > MAX_UINT256:
            _fail("cumulativeAmount is out of range")
    if canonical_json(o) != text:
        _fail("bytes are not canonical JSON")
    return o


def evidence_entries(b: Mapping[str, Any]) -> list[TranscriptEntry]:
    return [
        TranscriptEntry(
            b["workId"], t["turnIndex"], request_hash(t["request"]), response_hash(t["response"]), fingerprint_hash(_b64(t["fingerprints"])),
            t["inputTokens"], t["outputTokens"], int(t["cumulativeAmount"]), b["miner"], b["agent"],
        )
        for t in b["turns"]
    ]


@dataclass(frozen=True)
class EvidenceReport:
    ok: bool
    problems: list[str]
    bundle: dict[str, Any] | None
    entries: list[TranscriptEntry]
    leaves: list[str]
    transcript_root: str | None
    fingerprint_commitment: str | None
    evidence_hash: str


def verify_evidence(data: bytes, *, result: WorkResult | None = None, work_id: str | None = None, model_hash: str | None = None, miner: str | None = None, agent: str | None = None) -> EvidenceReport:
    """Recompute everything a bundle claims and compare it with the chain record. Does not re-run the model."""
    digest = sha256_hex(data)
    problems: list[str] = []
    if result and result.evidence_hash.lower() != digest:
        problems.append("Content hash does not match the recorded evidence hash")
    try:
        bundle = parse_evidence(data)
        entries = evidence_entries(bundle)
        leaves = [transcript_leaf(e) for e in entries]
    except (ValueError, TypeError, OverflowError, EncodingError) as e:
        # Content that cannot be encoded is a defect of the bundle, never an error of whoever checks it.
        return EvidenceReport(False, [*problems, str(e) or type(e).__name__], None, [], [], None, None, digest)
    root = transcript_root(leaves)
    fp = fingerprint_commitment([e.fingerprint_hash for e in entries])
    for name, want in (("workId", work_id), ("modelHash", model_hash), ("miner", miner), ("agent", agent)):
        if want is not None and want.lower() != bundle[name]:
            problems.append(f"{name} does not match the record")
    if result:
        checks = (
            ("Transcript root", result.transcript_root.lower(), root), ("Fingerprint commitment", result.fingerprint_commitment.lower(), fp),
            ("Turn count", result.turns, len(entries)), ("Input token total", result.input_tokens, sum(e.input_tokens for e in entries)),
            ("Output token total", result.output_tokens, sum(e.output_tokens for e in entries)),
        )
        problems += [f"{name} does not match the record" for name, a, b in checks if a != b]
    prev = 0
    for i, t in enumerate(bundle["turns"]):
        if len(t["promptTokens"]) != t["inputTokens"]:
            problems.append(f"Turn {i}: input token count differs from the prompt tokens")
        if len(t["response"]["tokens"]) != t["outputTokens"]:
            problems.append(f"Turn {i}: output token count differs from the response tokens")
        size = len(_b64(t["fingerprints"]))
        if size % FINGERPRINT_CHUNK_BYTES or (t["outputTokens"] > 0 and size == 0):
            problems.append(f"Turn {i}: fingerprint size is wrong")
        if int(t["cumulativeAmount"]) < prev:
            problems.append(f"Turn {i}: cumulative amount decreases")
        prev = int(t["cumulativeAmount"])
    return EvidenceReport(not problems, problems, bundle, entries, leaves, root, fp, digest)


# --- rewards, prices, compute, hashlock ------------------------------------------------------------------------------------------
def reward_leaf(epoch: int, account: str, amount: int) -> str:
    return to_hex(_keccak(abi_encode(["uint256", "address", "uint256"], [epoch, account, amount])))


def build_reward_tree(epoch: int, allocations: Mapping[str, int]) -> dict[str, Any]:
    items = sorted(((a.lower(), n) for a, n in allocations.items()))
    if len({a for a, _ in items}) != len(items):
        raise ValueError("duplicate reward account")
    leaves = [reward_leaf(epoch, a, n) for a, n in items]
    return {
        "root": merkle_root(leaves), "total": sum(n for _, n in items),
        "claims": [{"account": a, "amount": n, "leaf": leaves[i], "proof": merkle_proof(leaves, i)} for i, (a, n) in enumerate(items)],
    }


def turn_cost(input_tokens: int, output_tokens: int, price_in_per_m: int, price_out_per_m: int) -> int:
    return (input_tokens * price_in_per_m + output_tokens * price_out_per_m + 999_999) // 1_000_000


COMPUTE_METHOD = "2pt/v1"


def estimate_flops(parameters: int, input_tokens: int, output_tokens: int) -> int:
    return 2 * parameters * (input_tokens + output_tokens)


def max_input_tokens(canonical_request_bytes: int, messages: int) -> int:
    """Upper bound used to refuse absurd input counts without running the tokenizer."""
    return canonical_request_bytes + 16 * messages + 512


def hashlock_of(preimage: bytes | str) -> str:
    return sha256_hex(bytes32(preimage))


# --- EIP-712 (section 4) ----------------------------------------------------------------------------------------------------------
DOMAIN_NAMES = {
    "session": "infer/session/v1", "channel": "infer/channel/v1", "dispute": "infer/dispute/v1", "evidence": "infer/evidence/v1",
    "units": "infer/units/v1", "gateway": "infer/gateway/v1", "evidence_upload": "infer/evidence-upload/v1", "market": "infer/market/v1",
}


def _fields(spec: str) -> list[dict[str, str]]:
    return [dict(zip(("type", "name"), part.split(" "))) for part in spec.split(",")]


EIP712_TYPES = {
    "SessionResult": _fields("bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed"),
    "ChannelState": _fields("bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount"),
    "ChannelClose": _fields("bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash"),
    "Verdict": _fields("bytes32 disputeId,bytes32 workId,uint32 turnIndex,uint8 verdict,uint8 round,bytes32 evidenceHash,bytes32 reasonHash"),
    "TranscriptLeaf": _fields("bytes32 leaf"),
    "Unavailable": _fields("bytes32 workId,uint64 deadline"),
    "Delivery": _fields("bytes32 redemptionId"),
    "RequestAuth": _fields("bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt"),
    "Upload": _fields("bytes32 contentHash,bytes32 workId,uint64 expiresAt"),
    "Message": _fields("bytes32 roomId,address author,string kind,bytes32 bodyHash,uint256 nonce,uint64 sentAt"),
}


@dataclass(frozen=True)
class Eip712Context:
    """`contract` is the verifying contract of the SPEC section 4 row."""

    chain_id: int
    contract: str


def typed_message(domain: str, ctx: Eip712Context, primary: str, message: Mapping[str, Any]) -> SignableMessage:
    values = {}
    for f in EIP712_TYPES[primary]:
        v = message[f["name"]]
        values[f["name"]] = bytes32(v) if f["type"] == "bytes32" else to_checksum_address(v) if f["type"] == "address" else v
    return encode_typed_data(
        domain_data={"name": DOMAIN_NAMES[domain], "version": "1", "chainId": ctx.chain_id, "verifyingContract": to_checksum_address(ctx.contract)},
        message_types={primary: EIP712_TYPES[primary]}, message_data=values,
    )


def digest(msg: SignableMessage) -> str:
    return to_hex(_keccak(b"\x19" + msg.version + msg.header + msg.body))


def session_result_message(ctx: Eip712Context, session_id: str, r: WorkResult) -> SignableMessage:
    return typed_message("session", ctx, "SessionResult", {**r.to_json(), "sessionId": session_id, "flopsUsed": r.flops_used})


def channel_state_message(ctx: Eip712Context, s: ChannelState) -> SignableMessage:
    return typed_message("channel", ctx, "ChannelState", {**s.to_json(), "nonce": s.nonce, "cumulativeAmount": s.cumulative_amount})


def channel_close_message(ctx: Eip712Context, channel_id: str, nonce: int, cumulative_amount: int, r: WorkResult) -> SignableMessage:
    return typed_message("channel", ctx, "ChannelClose", {"channelId": channel_id, "nonce": nonce, "cumulativeAmount": cumulative_amount, "resultHash": work_result_hash(r)})


def verdict_message(ctx: Eip712Context, v: VerdictData) -> SignableMessage:
    return typed_message("dispute", ctx, "Verdict", {
        "disputeId": v.dispute_id, "workId": v.work_id, "turnIndex": v.turn_index, "verdict": v.verdict, "round": v.round,
        "evidenceHash": v.evidence_hash, "reasonHash": v.reason_hash,
    })


def transcript_leaf_message(ctx: Eip712Context, leaf: str) -> SignableMessage:
    return typed_message("dispute", ctx, "TranscriptLeaf", {"leaf": leaf})


def unavailable_message(ctx: Eip712Context, work: str, deadline: int) -> SignableMessage:
    return typed_message("evidence", ctx, "Unavailable", {"workId": work, "deadline": deadline})


def delivery_message(ctx: Eip712Context, redemption_id: str) -> SignableMessage:
    return typed_message("units", ctx, "Delivery", {"redemptionId": redemption_id})


def request_auth_message(ctx: Eip712Context, channel_id: str, body_hash: str, nonce: int, expires_at: int) -> SignableMessage:
    return typed_message("gateway", ctx, "RequestAuth", {"channelId": channel_id, "bodyHash": body_hash, "nonce": nonce, "expiresAt": expires_at})


def upload_message(ctx: Eip712Context, content_hash: str, work: str, expires_at: int) -> SignableMessage:
    return typed_message("evidence_upload", ctx, "Upload", {"contentHash": content_hash, "workId": work, "expiresAt": expires_at})


def market_message(ctx: Eip712Context, room_id: str, author: str, kind: str, body_hash: str, nonce: int, sent_at: int) -> SignableMessage:
    return typed_message("market", ctx, "Message", {"roomId": room_id, "author": author, "kind": kind, "bodyHash": body_hash, "nonce": nonce, "sentAt": sent_at})


def sign(msg: SignableMessage, private_key: str | bytes) -> str:
    """65-byte signature as 0x-hex."""
    return to_hex(bytes(Account.sign_message(msg, private_key).signature))


def recover(msg: SignableMessage, signature: str | bytes) -> str:
    """Signer address in lower case. EOA signatures only."""
    return Account.recover_message(msg, signature=to_bytes(signature)).lower()


_HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0


def signed_by_key(msg: SignableMessage, signature: str | bytes, signer: str) -> bool:
    """Whether a contract that takes signatures of plain keys only (ComputeChannel) will accept this one: 65 bytes, v of 27 or
    28, s in the lower half. `recover` is more tolerant, so it must not decide whether a signed payment is worth anything."""
    try:
        raw = to_bytes(signature)
        return len(raw) == 65 and raw[64] in (27, 28) and int.from_bytes(raw[32:64], "big") <= _HALF_ORDER and recover(msg, raw) == signer.lower()
    except Exception:  # noqa: BLE001 - eth-keys raises several unrelated types for malformed signatures
        return False


__all__ = [n for n, v in list(globals().items()) if not n.startswith("_") and (n.isupper() or getattr(v, "__module__", None) == __name__)]
