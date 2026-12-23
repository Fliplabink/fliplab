"""Writes packages/protocol/kats/*.json. `--check` fails when the committed files differ."""

import base64
import json
import sys
from pathlib import Path

from eth_account import Account
from eth_utils import keccak

import reference as R

OUT = Path(__file__).resolve().parent.parent / "kats"
CHAIN_ID = 31337
# Labels hashed into sample values, so every byte is reproducible.
def h(label: str) -> str:
    return R.hx(keccak(text=f"kat/{label}"))


def a(label: str) -> str:
    return h(label)[:42]


MINER, AGENT, CONTRACT = a("miner"), a("agent"), a("contract")
SIGNER_KEY = keccak(text="kat/signer key, test vectors only")
SIGNER = Account.from_key(SIGNER_KEY).address.lower()


def entry(i: int, session: str) -> dict:
    return {
        "sessionId": session, "turnIndex": i, "requestHash": h(f"request {i}"), "responseHash": h(f"response {i}"),
        "fingerprintHash": h(f"fingerprint {i}"), "inputTokens": 100 + 37 * i, "outputTokens": 20 + 11 * i,
        "cumulativeAmount": str((i + 1) * 1_234_567_890_123_456_789), "miner": MINER, "agent": AGENT,
    }


def transcript() -> dict:
    cases = []
    for i in range(8):
        e = entry(i, h("session"))
        cases.append({"entry": e, "leaf": R.hx(R.transcript_leaf(e))})
    big = {**entry(9, h("big")), "turnIndex": 2**32 - 1, "inputTokens": 2**53 - 1, "outputTokens": 2**53 - 1, "cumulativeAmount": str(2**256 - 1)}
    cases.append({"entry": big, "leaf": R.hx(R.transcript_leaf(big))})
    return {"cases": cases}


def merkle() -> dict:
    cases = []
    for n in (1, 2, 3, 5, 8):
        leaves = [R.transcript_leaf(entry(i, h("session"))) for i in range(n)]
        nodes = [keccak(x) for x in leaves]
        cases.append({
            "count": n, "leaves": [R.hx(x) for x in leaves], "root": R.hx(R.root_of(nodes)),
            "proofs": [[R.hx(p) for p in R.proof_of(nodes, i)] for i in range(n)],
        })
    return {"emptyRoot": R.hx(R.root_of([])), "cases": cases}


RESULT = {
    "transcriptRoot": h("root"), "fingerprintCommitment": h("fingerprints"), "evidenceHash": h("evidence"), "turns": 7,
    "inputTokens": 123_456, "outputTokens": 7_890, "flopsUsed": "123456789012345678901234567890",
}


def signed(digest: bytes) -> dict:
    sig = Account.unsafe_sign_hash(digest, SIGNER_KEY)
    return {"digest": R.hx(digest), "signer": SIGNER, "signature": R.hx(bytes(sig.signature))}


def digests() -> dict[str, dict]:
    env = {"chainId": CHAIN_ID, "verifyingContract": CONTRACT}

    def d(name, struct, values):
        return signed(R.eip712(name, CHAIN_ID, CONTRACT, struct, values))

    state = {"channelId": h("channel"), "nonce": "3", "cumulativeAmount": "5000000000000000001", "transcriptRoot": h("root"), "turnCount": 3}
    close = {"channelId": h("channel"), "nonce": "3", "cumulativeAmount": "5000000000000000001", "result": RESULT, "resultHash": R.hx(R.result_hash(RESULT))}
    verdict = {
        "disputeId": h("dispute"), "workId": h("channel"), "turnIndex": 2, "verdict": 1, "round": 0,
        "evidenceHash": h("evidence"), "reasonHash": h("reason"),
    }
    auth = {"channelId": h("channel"), "bodyHash": h("body"), "nonce": "42", "expiresAt": 1_900_000_000}
    upload = {"contentHash": h("evidence"), "workId": h("channel"), "expiresAt": 1_900_000_000}
    msg = {"roomId": h("room"), "author": AGENT, "kind": "deal_offer", "bodyHash": h("body"), "nonce": "9", "sentAt": 1_900_000_001}
    return {
        "channel-state": {**env, "state": state, **d(
            "infer/channel/v1", "ChannelState(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount)",
            [R.h32(state["channelId"]), 3, int(state["cumulativeAmount"]), R.h32(state["transcriptRoot"]), 3])},
        "session-result": {**env, "sessionId": h("session"), "result": RESULT, **d(
            "infer/session/v1",
            "SessionResult(bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed)",
            [R.h32(h("session")), *R.result_values(RESULT)])},
        "channel-close": {**env, **close, **d(
            "infer/channel/v1", "ChannelClose(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash)",
            [R.h32(close["channelId"]), 3, int(close["cumulativeAmount"]), R.h32(close["resultHash"])])},
        "verdict": {**env, "verdict": verdict, **d(
            "infer/dispute/v1", "Verdict(bytes32 disputeId,bytes32 workId,uint32 turnIndex,uint8 verdict,uint8 round,bytes32 evidenceHash,bytes32 reasonHash)",
            [R.h32(verdict["disputeId"]), R.h32(verdict["workId"]), 2, 1, 0, R.h32(verdict["evidenceHash"]), R.h32(verdict["reasonHash"])])},
        "transcript-leaf-signature": {**env, "leaf": h("leaf"), **d("infer/dispute/v1", "TranscriptLeaf(bytes32 leaf)", [R.h32(h("leaf"))])},
        "unavailable": {**env, "workId": h("channel"), "deadline": 1_900_000_000, **d(
            "infer/evidence/v1", "Unavailable(bytes32 workId,uint64 deadline)", [R.h32(h("channel")), 1_900_000_000])},
        "delivery": {**env, "redemptionId": h("redemption"), **d("infer/units/v1", "Delivery(bytes32 redemptionId)", [R.h32(h("redemption"))])},
        "request-auth": {**env, "auth": auth, **d(
            "infer/gateway/v1", "RequestAuth(bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt)",
            [R.h32(auth["channelId"]), R.h32(auth["bodyHash"]), 42, auth["expiresAt"]])},
        "evidence-upload": {**env, "upload": upload, **d(
            "infer/evidence-upload/v1", "Upload(bytes32 contentHash,bytes32 workId,uint64 expiresAt)",
            [R.h32(upload["contentHash"]), R.h32(upload["workId"]), upload["expiresAt"]])},
        "market-message": {**env, "message": msg, **d(
            "infer/market/v1", "Message(bytes32 roomId,address author,string kind,bytes32 bodyHash,uint256 nonce,uint64 sentAt)",
            [R.h32(msg["roomId"]), AGENT, keccak(text=msg["kind"]), R.h32(msg["bodyHash"]), 9, msg["sentAt"]])},
    }


CANONICAL_INPUTS = [
    {"b": 1, "a": [True, False, None], "A": "x"},
    {"text": "quote \" slash / back \\ nl \n tab \t bell \u0007 del \u007f sep \u2028 \u00e9 \u4e2d"},
    {"\U0001f600": 1, "\uffff": 2, "\u00e9": 3, "z": 4, "": 5},  # code point order, not UTF-16 order
    {"n": [0, -1, 9007199254740991, -9007199254740991], "nested": {"y": {}, "x": []}},
    "plain", 7, [], {},
]


def canonical() -> dict:
    cases = []
    for v in CANONICAL_INPUTS:
        text = R.canonical(v)
        cases.append({"value": v, "canonical": text, "utf8Hex": "0x" + text.encode().hex(), "keccak256": R.hx(keccak(text=text)), "sha256": R.hx(R.sha256(text.encode()))})
    return {"cases": cases}


def evidence() -> dict:
    turns = []
    amount = 0
    specs = [
        ([{"role": "user", "content": "Say hello in caf\u00e9 style \u2615"}], "Hello \u2615\n", None),
        ([{"role": "user", "content": "Say hello in caf\u00e9 style \u2615"}, {"role": "assistant", "content": "Hello \u2615\n"}, {"role": "user", "content": "List files"}], "",
         R.canonical([{"id": "call_1", "type": "function", "function": {"name": "ls", "arguments": "{\"path\":\".\"}"}}])),
    ]
    entries = []
    work = h("evidence work")
    for i, (messages, content, calls) in enumerate(specs):
        prompt = [(7 * k + i) % 32_000 for k in range(12 + 5 * i)]
        output = [(13 * k + i) % 32_000 for k in range(40 - 10 * i)]
        fp = b"".join(keccak(text=f"kat/fp {i} {c} {b}") for c in range((len(output) + 31) // 32) for b in range(9))
        fp = fp[: 258 * ((len(output) + 31) // 32)]
        amount += 1000 + i
        request = {"messages": messages, "model": "kat/model", "max_tokens": 64, "seed": 7, "temperature": "0.7"}
        if i == 1:
            request["tools"] = R.canonical([{"type": "function", "function": {"name": "ls", "parameters": {"type": "object"}}}])
        response = {"content": content, "finish_reason": "tool_calls" if calls else "stop", "tokens": output}
        if calls:
            response["tool_calls"] = calls
        turns.append({
            "turnIndex": i, "request": request, "response": response, "promptTokens": prompt, "fingerprints": base64.b64encode(fp).decode(),
            "inputTokens": len(prompt), "outputTokens": len(output), "cumulativeAmount": str(amount),
        })
        entries.append({
            "sessionId": work, "turnIndex": i, "requestHash": R.hx(keccak(text=R.canonical(request))), "responseHash": R.hx(keccak(text=R.canonical(response))),
            "fingerprintHash": R.hx(keccak(fp)), "inputTokens": len(prompt), "outputTokens": len(output), "cumulativeAmount": str(amount), "miner": MINER, "agent": AGENT,
        })
    bundle = {"v": "infer/evidence/v1", "workId": work, "modelHash": h("model"), "modelId": "kat/model", "miner": MINER, "agent": AGENT, "turns": turns}
    text = R.canonical(bundle)
    leaves = [R.transcript_leaf(e) for e in entries]
    return {
        "bundle": bundle, "canonical": text, "evidenceHash": R.hx(R.sha256(text.encode())), "entries": entries, "leaves": [R.hx(x) for x in leaves],
        "transcriptRoot": R.hx(R.root_of([keccak(x) for x in leaves])),
        "fingerprintCommitment": R.hx(R.root_of([keccak(R.h32(e["fingerprintHash"])) for e in entries])),
    }


def rewards() -> dict:
    epoch = 12
    items = sorted((a(f"account {i}"), (i + 1) * 10**18 + i) for i in range(5))
    leaves = [R.reward_leaf(epoch, acct, amt) for acct, amt in items]
    nodes = [keccak(x) for x in leaves]
    return {
        "epoch": epoch, "root": R.hx(R.root_of(nodes)), "total": str(sum(n for _, n in items)),
        "claims": [{"account": acct, "amount": str(amt), "leaf": R.hx(leaves[i]), "proof": [R.hx(p) for p in R.proof_of(nodes, i)]} for i, (acct, amt) in enumerate(items)],
    }


def hashlock() -> dict:
    pre = [bytes(32), R.h32(h("preimage")), b"\xff" * 32]
    return {"cases": [{"preimage": R.hx(p), "hashlock": R.hx(R.sha256(p))} for p in pre]}


def ids() -> dict:
    from eth_abi import encode

    return {
        "chainId": CHAIN_ID, "contract": CONTRACT, "agent": AGENT, "nonce": "4",
        "workId": R.hx(keccak(encode(["uint256", "address", "address", "uint256"], [CHAIN_ID, CONTRACT, AGENT, 4]))),
        "auditWorkId": h("channel"), "auditTurnIndex": 5,
        "auditDisputeId": R.hx(keccak(encode(["string", "bytes32", "uint32"], ["audit", R.h32(h("channel")), 5]))),
        "prices": [
            {"inputTokens": i, "outputTokens": o, "priceInPerM": str(pi), "priceOutPerM": str(po), "cost": str(-(-(i * pi + o * po) // 10**6))}
            for i, o, pi, po in ((0, 0, 5, 5), (1, 0, 1, 1), (1000, 500, 2 * 10**18, 6 * 10**18), (999_999, 1, 1, 1), (1_000_000, 0, 7, 9), (3, 7, 10**18 + 1, 3))
        ],
        "flops": {"parameters": "134515008", "inputTokens": 100, "outputTokens": 28, "flopsUsed": str(2 * 134_515_008 * 128)},
    }


def main() -> None:
    files = {"transcript-leaf": transcript(), "merkle": merkle(), "canonical-json": canonical(), "evidence": evidence(), "rewards": rewards(), "hashlock": hashlock(), "ids": ids(), **digests()}
    check = "--check" in sys.argv
    OUT.mkdir(exist_ok=True)
    stale = []
    for name, data in files.items():
        text = json.dumps(data, indent=2, ensure_ascii=True) + "\n"
        path = OUT / f"{name}.json"
        if check:
            if not path.exists() or path.read_text() != text:
                stale.append(name)
        else:
            path.write_text(text)
    if stale:
        sys.exit(f"KAT files are stale: {', '.join(stale)}")
    print(f"{'Checked' if check else 'Wrote'} {len(files)} KAT files")


if __name__ == "__main__":
    main()
