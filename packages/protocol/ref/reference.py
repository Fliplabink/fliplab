"""Independent reference for packages/protocol/SPEC.md: hashlib, eth-abi and hand-written EIP-712 only.

It deliberately does not import the SDKs, so a shared mistake cannot hide.
Run `python packages/protocol/ref/generate.py` to rewrite kats/*.json.
"""

import hashlib
import json

from eth_abi import encode
from eth_utils import keccak

DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"


def h32(x: str) -> bytes:
    b = bytes.fromhex(x.removeprefix("0x"))
    assert len(b) == 32
    return b


def hx(b: bytes) -> str:
    return "0x" + b.hex()


def sha256(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


def canonical(value) -> str:
    """Only used on values without lone surrogates; json.dumps then escapes exactly like JSON.stringify."""

    def check(v):
        assert not isinstance(v, float), "no floats"
        for x in v.values() if isinstance(v, dict) else v if isinstance(v, list) else ():
            check(x)

    check(value)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def parent(a: bytes, b: bytes) -> bytes:
    return keccak(min(a, b) + max(a, b))


def root_of(nodes: list[bytes]) -> bytes:
    if not nodes:
        return bytes(32)
    while len(nodes) > 1:
        pairs = [nodes[i : i + 2] for i in range(0, len(nodes), 2)]
        nodes = [parent(*p) if len(p) == 2 else p[0] for p in pairs]
    return nodes[0]


def proof_of(nodes: list[bytes], index: int) -> list[bytes]:
    if len(nodes) <= 1:
        return []
    pairs = [nodes[i : i + 2] for i in range(0, len(nodes), 2)]
    own = pairs[index // 2]
    sibling = [own[1 - index % 2]] if len(own) == 2 else []
    return sibling + proof_of([parent(*p) if len(p) == 2 else p[0] for p in pairs], index // 2)


LEAF_TYPES = ["bytes32", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "uint256", "uint256", "address", "address"]


def transcript_leaf(e: dict) -> bytes:
    return keccak(encode(LEAF_TYPES, [
        h32(e["sessionId"]), e["turnIndex"], h32(e["requestHash"]), h32(e["responseHash"]), h32(e["fingerprintHash"]),
        e["inputTokens"], e["outputTokens"], int(e["cumulativeAmount"]), e["miner"], e["agent"],
    ]))


RESULT_TYPES = ["bytes32", "bytes32", "bytes32", "uint32", "uint64", "uint64", "uint256"]
RESULT_KEYS = ["transcriptRoot", "fingerprintCommitment", "evidenceHash", "turns", "inputTokens", "outputTokens", "flopsUsed"]


def result_values(r: dict) -> list:
    return [h32(r[k]) for k in RESULT_KEYS[:3]] + [int(r[k]) for k in RESULT_KEYS[3:]]


def result_hash(r: dict) -> bytes:
    return keccak(encode(RESULT_TYPES, result_values(r)))


def eip712(name: str, chain_id: int, contract: str, struct: str, values: list) -> bytes:
    """`struct` is the full type string. Dynamic strings must be passed as their keccak256 with type bytes32."""
    fields = [f.split(" ")[0] for f in struct[struct.index("(") + 1 : -1].split(",")]
    types = ["bytes32" if t == "string" else t for t in fields]
    domain = keccak(encode(
        ["bytes32", "bytes32", "bytes32", "uint256", "address"],
        [keccak(text=DOMAIN_TYPE), keccak(text=name), keccak(text="1"), chain_id, contract],
    ))
    body = keccak(encode(["bytes32", *types], [keccak(text=struct), *values]))
    return keccak(b"\x19\x01" + domain + body)


def reward_leaf(epoch: int, account: str, amount: int) -> bytes:
    return keccak(encode(["uint256", "address", "uint256"], [epoch, account, amount]))
