"""Runs the Python client against the real contracts on a private anvil and the real miner node with its small demo model.

Skipped when anvil/forge or the miner node is missing.
"""

import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[3]
CONTRACTS = ROOT / "packages" / "contracts"
# Well-known anvil accounts (public test mnemonic).
KEYS = [
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
]
T = 10**18
MODEL = "infer-ref-a"
MINER_SRC = ROOT / "miner" / "miner-node" / "src"
needs = [
    pytest.mark.skipif(not shutil.which("anvil") or not shutil.which("forge"), reason="needs Foundry"),
    pytest.mark.skipif(not (MINER_SRC / "infer_miner" / "__main__.py").exists() or importlib.util.find_spec("fastapi") is None, reason="needs the miner node"),
]
pytestmark = needs


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url: str, proc: subprocess.Popen, seconds: float = 60) -> None:
    end = time.time() + seconds
    while time.time() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"process ended with {proc.returncode}")
        try:
            if httpx.get(url, timeout=1).status_code < 500:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.2)
    raise TimeoutError(url)


class Evidence(BaseHTTPRequestHandler):
    files: dict[str, bytes] = {}

    def _reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        self.files[self.path] = self.rfile.read(int(self.headers["content-length"]))
        self._reply(204)

    def do_GET(self):
        body = self.files.get(self.path)
        self._reply(200, body) if body is not None else self._reply(404)

    def log_message(self, *_):
        pass


@pytest.fixture(scope="module")
def net(tmp_path_factory):
    from infer_sdk import InferClient

    tmp = tmp_path_factory.mktemp("net")
    procs = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Evidence)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    evidence_url = f"http://127.0.0.1:{server.server_port}"
    try:
        port = free_port()
        rpc = f"http://127.0.0.1:{port}"
        anvil = subprocess.Popen(["anvil", "--port", str(port), "--silent", "--chain-id", "31337"], stdout=subprocess.DEVNULL)
        procs.append(anvil)
        end = time.time() + 20
        while time.time() < end:
            try:
                httpx.post(rpc, json={"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}, timeout=1)
                break
            except httpx.HTTPError:
                time.sleep(0.1)
        # A project root of its own (kept between runs for the compiler cache), so no shared deployment file is written.
        base = Path(__file__).resolve().parents[1] / ".pytest_cache" / "chain"
        shutil.rmtree(base / "packages", ignore_errors=True)
        shutil.rmtree(base / "deployments", ignore_errors=True)
        root = base / "packages" / "contracts"
        root.mkdir(parents=True)
        (base / "deployments").mkdir()
        (base / "packages" / "config").mkdir()
        for n in ("src", "script", "lib", "node_modules"):
            (root / n).symlink_to(CONTRACTS / n)
        shutil.copy(CONTRACTS / "foundry.toml", root)
        shutil.copy(CONTRACTS.parent / "config" / "params.json", base / "packages" / "config")
        subprocess.run(
            ["forge", "script", "script/Deploy.s.sol", "--root", str(root), "--rpc-url", rpc, "--broadcast", "--slow", "--offline", "--private-key", KEYS[0], "--out", str(base / "out"), "--cache-path", str(base / "cache")],
            cwd=root, env={**os.environ, "TOKEN_NAME": "Test Token", "TOKEN_SYMBOL": "TEST"}, check=True, stdout=subprocess.DEVNULL,
        )
        deployment = json.loads((base / "deployments" / "31337.json").read_text())

        def client(i: int) -> InferClient:
            return InferClient(rpc_url=rpc, deployment=deployment, account=KEYS[i], evidence_url=evidence_url)

        owner, miner, agent = client(0), client(1), client(2)
        # From the chain, so nothing here depends on the amounts in params.ts.
        stake = 2 * owner.registry.required_stake(10) + 1_000 * T
        for c in (miner, agent):
            owner.token.transfer(c.contracts.account.address, stake + owner.disputes.bond() + 1_000 * T)
        mport = free_port()
        env = {
            **os.environ, "PYTHONPATH": str(MINER_SRC), "CHAIN_ID": "31337", "RPC_URL": rpc, "DEPLOYMENTS_JSON": json.dumps(deployment), "MINER_PRIVATE_KEY": KEYS[1], "MODELS": MODEL,
            "PUBLIC_ENDPOINT": f"http://127.0.0.1:{mport}", "HOST": "127.0.0.1", "PORT": str(mport), "EVIDENCE_URL": evidence_url, "PRICE_INPUT_PER_M": str(2 * T), "PRICE_OUTPUT_PER_M": str(6 * T),
            "MINER_MODE": "demo", "MINER_STAKE": str(stake), "CAPACITY_GN": "10", "DATA_DIR": str(tmp / "miner"), "POLL_SECONDS": "0.5",
        }
        log = open(tmp / "miner.log", "w")
        node = subprocess.Popen([sys.executable, "-m", "infer_miner", "run"], env=env, stdout=log, stderr=subprocess.STDOUT)
        procs.append(node)
        try:
            wait_http(f"http://127.0.0.1:{mport}/health", node)
        except Exception as e:
            raise RuntimeError((tmp / "miner.log").read_text()[-3000:]) from e
        yield {"owner": owner, "miner": miner, "agent": agent, "client": client, "log": tmp / "miner.log", "tmp": tmp}
    finally:
        for p in procs:
            p.terminate()
        server.shutdown()


def test_paid_channel_with_the_real_miner(net):
    from infer_sdk import ChannelSession, FileChannelStore, TurnRefused
    from infer_sdk.http import raise_for_status  # noqa: F401
    import infer_sdk.session as session

    agent, miner = net["agent"], net["miner"].contracts.account.address
    store = FileChannelStore(net["tmp"] / "channels")
    now = agent.contracts.w3.eth.get_block("latest")["timestamp"]
    s = ChannelSession.open(agent, store, miner=miner, model_id=MODEL, deposit=5 * T, expiry=now + 86_400)
    a = s.turn({"messages": [{"role": "user", "content": "Hello"}], "max_tokens": 24, "temperature": 0.5, "seed": 3})
    assert a.turn.response_checked and a.state_delivered and a.turn.cost > 0
    s = ChannelSession.resume(agent, store, s.id)
    chunks = []
    b = s.turn({"messages": [{"role": "user", "content": "Hello"}, {"role": "assistant", "content": a.content}, {"role": "user", "content": "More \u2028 caf\u00e9"}], "max_tokens": 40, "stream": True}, chunks.append)
    assert "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks if c["choices"]) == b.content
    s.top_up(T)
    assert s.deposit == 6 * T

    # A client that expects a lower price refuses the turn.
    real = s.record
    s.record = {**real, "priceOutPerM": "1", "priceInPerM": "1"}
    with pytest.raises(TurnRefused, match="higher than the listed price"):
        s.turn({"messages": [{"role": "user", "content": "Hello"}], "max_tokens": 8})
    # That turn stays unpaid, so the miner refuses a cooperative close and this side closes alone.
    s.record = {**real, "authNonce": s.record["authNonce"]}
    out = s.close(miner_submit_seconds=1)
    assert not out.cooperative and out.status == "Closing", out
    assert session.CloseOutcome is type(out)


def test_cooperative_close_and_evidence(net):
    from infer_sdk import ChannelSession, MemoryChannelStore

    agent, miner = net["agent"], net["miner"].contracts.account.address
    now = agent.contracts.w3.eth.get_block("latest")["timestamp"]
    s = ChannelSession.open(agent, MemoryChannelStore(), miner=miner, model_id=MODEL, deposit=5 * T, expiry=now + 86_400)
    for text in ("one", "two"):
        s.turn({"messages": [{"role": "user", "content": text}], "max_tokens": 12})
    before = agent.token.balance_of(agent.contracts.account.address)
    out = s.close()
    assert (out.status, out.cooperative) == ("Settled", True), out
    assert agent.token.balance_of(agent.contracts.account.address) - before == 5 * T - out.paid
    report = agent.proofs.check_evidence(s.id)
    assert report.ok, report.problems
    p = agent.proofs.get(s.id)
    assert p["result"].turns == 2 and p["coSigned"] and p["isChannel"]
    assert agent.proofs.verify_entry(s.id, report.entries[1], __import__("infer_sdk").merkle_proof(report.leaves, 1))
    _, dispute = agent.disputes.open(work_id=s.id, turn_index=0, claim="BadTranscript")
    assert agent.disputes.get(dispute)["claim"] == "BadTranscript"


def test_session_flow(net):
    from infer_sdk import SessionFlow

    agent, miner = net["agent"], net["miner"].contracts.account.address
    model = next(m for m in agent.registry.models(miner) if m["modelId"] == MODEL)
    now = agent.contracts.w3.eth.get_block("latest")["timestamp"]
    flow = SessionFlow(agent)
    sid, wire = flow.post(model_id=MODEL, model_hash=model["modelHash"], request={"messages": [{"role": "user", "content": "Hi"}], "max_tokens": 16}, fee=2 * T, flops=9 * 10**7, max_latency_ms=60_000, accept_deadline=now + 30)
    assert flow.wait_for_accept(sid, poll=0.2) == miner
    answer, result, tx = flow.run(sid, wire)
    assert result.turns == 1 and tx.startswith("0x") and answer.finish_reason
    assert agent.sessions.get(sid)["status"] == "Submitted"
    agent.sessions.confirm(sid)
    assert agent.sessions.get(sid)["status"] == "Settled"
    assert agent.proofs.check_evidence(sid).ok


def test_errors_and_spend_vault(net):
    from infer_sdk import ContractError

    agent, other = net["agent"], net["client"](3)
    key = other.contracts.account.address
    agent.spend_vault.deposit(10 * T)
    now = agent.contracts.w3.eth.get_block("latest")["timestamp"]
    agent.spend_vault.set_delegate(key, total_budget=3 * T, per_channel_cap=T, per_day_cap=3 * T, expiry=now + 90_000)
    miner = net["miner"].contracts.account.address
    model_hash = agent.registry.models(miner)[0]["modelHash"]
    owner = agent.contracts.account.address
    with pytest.raises(ContractError, match="more than the limit of 1 per channel") as e:
        other.channels.open(miner=miner, model_hash=model_hash, deposit=2 * T, expiry=now + 80_000, owner=owner)
    assert e.value.code == "OverChannelCap"
    _, cid = other.channels.open(miner=miner, model_hash=model_hash, deposit=T, expiry=now + 80_000, owner=owner)
    c = other.channels.get(cid)
    assert (c["agent"], c["signer"], c["status"]) == (owner, key, "Open")
    assert agent.spend_vault.remaining(owner, key) == 2 * T
    preimage, lock = agent.hashlock.new_secret()
    _, deal = agent.hashlock.lock(token=agent.contracts.address("InferenceToken"), amount=T, recipient=miner, hashlock=lock, timeout=now + 7200)
    net["miner"].hashlock.claim(deal, preimage)
    assert agent.hashlock.get(deal)["state"] == "claimed"
    agent.staking.stake(5 * T)
    assert agent.staking.get(owner)["staked"] == 5 * T
    assert agent.rewards.overview()["reserveBalance"] == 0
