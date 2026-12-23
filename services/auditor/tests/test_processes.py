"""The miner and the auditor as separate programs, together with the real evidence store and gateway of this repository.

Skipped when those two are not built (`pnpm --filter @infer/evidence --filter @infer/gateway build`).
"""

import json
import os
import shutil
import socket
import subprocess
import sys
import time

import httpx
import pytest
from conftest import E18, MINER_KEY, OPERATOR_KEY, ROOT, nf
from eth_utils import to_checksum_address

from infer_miner import protocol as p
from infer_miner.models.registry import known_models

DIST = {name: ROOT / f"services/{name}/dist/index.js" for name in ("evidence", "gateway")}
pytestmark = pytest.mark.skipif(not shutil.which("node") or not all(d.exists() for d in DIST.values()), reason="evidence store or gateway not built")
PYTHONPATH = os.pathsep.join(str(ROOT / d) for d in ("services/auditor/src", "miner/miner-node/src", "packages/sdk-py/src"))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(what, seconds=40):
    end, last = time.time() + seconds, None
    while time.time() < end:
        try:
            if last := what():
                return last
        except httpx.HTTPError as e:
            last = e
        time.sleep(0.2)
    raise AssertionError(f"timed out, last answer: {last}")


@pytest.fixture
def start(net, tmp_path):
    running = []

    def run(name: str, command: list[str], port: int = 0, **env) -> str:
        port, log = port or free_port(), open(tmp_path / f"{name}.log", "w")
        base = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
        process = subprocess.Popen(command, stdout=log, stderr=log, cwd=tmp_path, env={
            **base, **net.env, "CHAIN_ID": "31337", "HOST": "127.0.0.1", "PORT": str(port), "PYTHONPATH": PYTHONPATH,
            "DATA_DIR": str(tmp_path / name), "POLL_SECONDS": "0.3", **env,
        })
        running.append(process)

        def healthy():
            assert process.poll() is None, (tmp_path / f"{name}.log").read_text()[-3000:]
            return httpx.get(f"http://127.0.0.1:{port}/health").status_code == 200

        wait_for(healthy)
        return f"http://127.0.0.1:{port}"

    yield run
    for process in running:
        process.terminate()
    for process in running:
        process.wait(timeout=30)


class Remote(nf.Node):
    """Speaks to the miner through the gateway, with the buyer's signatures of the shared test client."""

    def __init__(self, net, gateway: str):
        self.chain, self.nonce, self.client = net.buyer, 0, httpx.Client(base_url=gateway, timeout=30)
        self.info = next(m for m in known_models().values() if m.model_id == "infer-ref-a")

    model = property(lambda self: self.info)


def test_services_work_together(net, start, tmp_path):
    evidence = start("evidence", ["node", str(DIST["evidence"])], EVIDENCE_DIR=str(tmp_path / "store"))
    gateway = start("gateway", ["node", str(DIST["gateway"])], REFRESH_SECONDS="1")
    port = free_port()
    settings = {k: nf.make_env(tmp_path)[k] for k in ("MODELS", "PRICE_INPUT_PER_M", "PRICE_OUTPUT_PER_M", "MINER_MODE")}
    miner = start(
        "miner", [sys.executable, "-m", "infer_miner", "run"], port, **settings, PUBLIC_ENDPOINT=f"http://127.0.0.1:{port}",
        EVIDENCE_URL=evidence, GATEWAY_URL=gateway, MINER_PRIVATE_KEY=MINER_KEY, GATEWAY_HEARTBEAT_SECONDS="5",
    )
    auditor = start(
        "auditor", [sys.executable, "-m", "infer_auditor", "run"], EVIDENCE_URL=evidence, AUDITOR_KEY=OPERATOR_KEY,
        AUDIT_EPOCH_MODE="immediate", AUDIT_RATE_BPS="10000",
    )
    address = nf.MINER

    def listed():
        items = httpx.get(f"{gateway}/v1/miners").json()["items"]
        return next((m for m in items if m["address"].lower() == address and m["reportedLastSeen"]), None)

    assert wait_for(listed)["demo"] is True
    assert "infer-ref-a" in httpx.get(f"{gateway}/v1/models").text

    # A channel through the gateway: one plain turn, one streamed turn, a cooperative close.
    buyer = Remote(net, gateway)
    net.buyer.ensure_allowance("ComputeChannel", 10 * E18)
    net.buyer.send("ComputeChannel", "openChannel", to_checksum_address(address), p.bytes32(buyer.info.model_hash), 10 * E18, net.buyer.now() + 86400)
    work = net._created("ComputeChannel", "ChannelOpened")["channelId"]
    first = wait_for(lambda: (r := buyer.turn(work=work)).status_code == 200 and r).json()
    streamed = buyer.turn("What is a stake?", work=work, state=buyer.sign_state(first["infer"]["nextState"]), stream=True)
    assert streamed.status_code == 200 and streamed.text.rstrip().endswith("data: [DONE]"), streamed.text
    receipts = [json.loads(line[6:]) for line in streamed.text.splitlines() if line.startswith("data: {") and "nextState" in line]
    state = buyer.sign_state((receipts[-1].get("infer") or receipts[-1])["nextState"])
    closed = buyer.client.post(f"/channels/{work}/close", json=state)
    assert closed.status_code == 200, closed.text

    proof = wait_for(lambda: net.buyer.proof(work))
    assert proof.result.turns == 2 and httpx.get(f"{evidence}/evidence/{proof.result.evidence_hash[2:]}").status_code == 200
    audit = wait_for(lambda: next((a for a in httpx.get(f"{auditor}/audits").json()["items"] if a["workId"] == work and a["outcome"] != "pending"), None))
    assert audit["outcome"] == "pass" and audit["txHash"], audit
    assert httpx.get(f"{miner}/health").json()["ok"] is True
