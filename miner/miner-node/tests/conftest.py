from __future__ import annotations

import functools
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from eth_account import Account
from eth_utils import to_checksum_address
from fastapi.testclient import TestClient

from infer_miner import protocol as p
from infer_miner.app import build_app, load_models
from infer_miner.chain import Chain, Channel, ChainError, Proof, Session, contract_abis
from infer_miner.config import CONTRACTS, Settings, load, load_deployment

ROOT = Path(__file__).resolve().parents[3]
CONTRACTS_DIR = ROOT / "packages/contracts"
# Well-known anvil development keys. The first one deploys, so it is also the operator verifier.
OPERATOR_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
MINER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
BUYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
OTHER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
OWNER_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"
NEXT_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"
OWNER = Account.from_key(OWNER_KEY).address
MINER, BUYER = (Account.from_key(k).address.lower() for k in (MINER_KEY, BUYER_KEY))
WORK = "0x" + "11" * 32
E18 = 10**18


def deployment_json() -> str:
    return json.dumps({"chainId": 31337, "startBlock": 0, "contracts": {n: "0x" + f"{i + 1:040x}" for i, n in enumerate(CONTRACTS)}})


def make_env(tmp_path, **extra) -> dict[str, str]:
    return {
        "CHAIN_ID": "31337", "RPC_URL": "http://127.0.0.1:1", "DEPLOYMENTS_JSON": deployment_json(), "EVIDENCE_URL": "http://evidence.test",
        "MINER_PRIVATE_KEY": MINER_KEY, "MODELS": "infer-ref-a", "PUBLIC_ENDPOINT": "http://127.0.0.1:9", "PRICE_INPUT_PER_M": str(E18),
        "PRICE_OUTPUT_PER_M": str(2 * E18), "MINER_MODE": "demo", "DATA_DIR": str(tmp_path), **extra,
    }


class FakeChain:
    """In-memory stand-in for the RPC client. Signatures are real."""

    def __init__(self):
        self.chain_id, self.account = 31337, Account.from_key(MINER_KEY)
        self.addresses = json.loads(deployment_json())["contracts"]
        self.channels: dict[str, Channel] = {}
        self.sessions: dict[str, Session] = {}
        self.proofs: dict[str, Proof] = {}
        self.disputes: dict = {}
        self.sent: list[tuple] = []
        self.time = int(time.time())
        self.listings: list = []
        self.values: dict[tuple[str, str], object] = {("MinerRegistry", "stateOf"): 1}
        self.owner = None

    address = property(lambda self: self.account.address.lower())
    key = property(lambda self: bytes(self.account.key))

    def ctx(self, contract):
        return p.Eip712Context(self.chain_id, self.addresses[contract])

    def now(self):
        return self.time

    def channel(self, work_id):
        return self.channels.get(work_id)

    def session(self, work_id):
        return self.sessions.get(work_id)

    def proof(self, work_id):
        return self.proofs.get(work_id)

    def dispute(self, dispute_id):
        return self.disputes[dispute_id]

    def call(self, contract, fn, *args):
        if fn == "modelsOf":
            return self.listings
        if (contract, fn) in self.values:
            v = self.values[(contract, fn)]
            return v(*args) if callable(v) else v
        raise ChainError(f"no value for {contract}.{fn}")

    def verify_signature(self, signer, message, signature):
        try:
            return p.recover(message, signature) == signer
        except Exception:
            return False

    def send(self, contract, fn, *args):
        self.sent.append((contract, fn, args))
        return "0x" + "ab" * 32


class Evidence:
    def __init__(self):
        self.blobs: dict[str, bytes] = {}
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        name = request.url.path.rsplit("/", 1)[-1]
        if request.method == "PUT":
            assert p.sha256_hex(request.content) == "0x" + name
            self.blobs[name] = request.content
            return httpx.Response(201)
        return httpx.Response(200, content=self.blobs[name]) if name in self.blobs else httpx.Response(404)


class Node:
    def __init__(self, tmp_path, **env):
        self.settings: Settings = load(Settings, make_env(tmp_path, **env))
        self.chain, self.evidence = FakeChain(), Evidence()
        self.models = load_models(self.settings)
        self.nonce = 0
        self.start()

    def start(self):
        """Also used to simulate a restart: the journal file is the only thing that survives."""
        self.app = build_app(self.settings, chain=self.chain, models=self.models, start_worker=False, http=httpx.Client(transport=httpx.MockTransport(self.evidence)))
        self.engine, self.worker = self.app.state.engine, self.app.state.worker
        self.client = TestClient(self.app)

    @property
    def model(self):
        return self.models[0].info

    def open_channel(self, deposit=10**18, work=WORK, **changes):
        c = Channel(BUYER, BUYER, MINER, self.model.model_hash, deposit, self.chain.time + 86400, "Open", 0, 0, 0)
        self.chain.channels[work] = replace(c, **changes)

    def open_session(self, request, fee=10**18, work=WORK, **changes):
        now = self.chain.time
        s = Session(self.model.model_hash, 0, 0, False, fee, BUYER, p.ZERO_ADDRESS, now + 600, p.canonical_hash(p.to_wire(request)), "Accepted", MINER, BUYER, now, 0)
        self.chain.sessions[work] = replace(s, **changes)
        self.chain.values[("SessionEscrow", "deadlinesOf")] = (now + 600, 0)

    def auth(self, request, work=WORK, key=BUYER_KEY, nonce=None, expires=None):
        self.nonce += 1
        nonce = self.nonce if nonce is None else nonce
        expires = int(time.time()) + 60 if expires is None else expires
        message = p.request_auth_message(self.chain.ctx("SpendVault"), work, p.canonical_hash(p.to_wire(request)), nonce, expires)
        return {"nonce": str(nonce), "expiresAt": expires, "signature": p.sign(message, key)}

    def sign_state(self, state_json, key=BUYER_KEY):
        s = p.ChannelState.from_json(state_json)
        return {"state": state_json, "signature": p.sign(p.channel_state_message(self.chain.ctx("ComputeChannel"), s), key)}

    def turn(self, text="What is a miner?", kind="channels", work=WORK, state=None, auth=None, **extra):
        request = {"model": self.model.model_id, "messages": [{"role": "user", "content": text}], "max_tokens": 64, **extra}
        body = {"request": request, "auth": auth or self.auth(request, work)}
        if state:
            body["state"] = state
        return self.client.post(f"/{kind}/{work}/turns", json=body)


@pytest.fixture
def node(tmp_path):
    n = Node(tmp_path)
    n.open_channel()
    return n


@pytest.fixture
def make_node(tmp_path):
    return lambda **env: Node(tmp_path, **env)


# --- real contracts on a private anvil ------------------------------------------------------------------------------------
def _deploy(url: str, work: Path) -> str:
    """Runs the deploy script from a private copy, so it neither touches deployments/ nor another build's cache."""
    project = work / "packages/contracts"
    for d in (project, work / "packages/config", work / "deployments"):
        d.mkdir(parents=True, exist_ok=True)
    for name in ("src", "script"):
        shutil.rmtree(project / name, ignore_errors=True)
        shutil.copytree(CONTRACTS_DIR / name, project / name)
    shutil.copy(CONTRACTS_DIR / "foundry.toml", project)
    shutil.copy(ROOT / "packages/config/params.json", work / "packages/config")
    for name in ("lib", "node_modules"):
        if not (project / name).exists():
            (project / name).symlink_to(CONTRACTS_DIR / name)
    # --slow: sent in parallel, a transaction can arrive out of order on a busy machine, and anvil then keeps the rest queued for good.
    r = subprocess.run(
        ["forge", "script", "script/Deploy.s.sol", "--rpc-url", url, "--broadcast", "--slow", "--offline", "--private-key", OPERATOR_KEY],
        cwd=project, env={**os.environ, "TOKEN_NAME": "Test Token", "TOKEN_SYMBOL": "TEST"}, capture_output=True, text=True, timeout=600,
    )
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    return (work / "deployments/31337.json").read_text()


@functools.cache
def _compiled(name: str) -> dict:
    with tempfile.TemporaryDirectory() as folder:
        r = subprocess.run(["forge", "build", f"src/{name}.sol", "--offline", "--out", f"{folder}/out", "--cache-path", f"{folder}/cache"], cwd=CONTRACTS_DIR, capture_output=True, text=True, timeout=600)
        assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
        return json.loads(Path(folder, f"out/{name}.sol/{name}.json").read_text())


@pytest.fixture(scope="session")
def anvil(request):
    missing = [t for t in ("anvil", "forge") if not shutil.which(t)]
    if missing or not (CONTRACTS_DIR / "script/Deploy.s.sol").exists() or not (ROOT / "packages/config/params.json").exists():
        pytest.skip("needs anvil, forge, the deploy script and packages/config/params.json")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    process = subprocess.Popen(["anvil", "--port", str(port), "--silent"])
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(100):
            try:
                httpx.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []})
                break
            except httpx.HTTPError:
                time.sleep(0.1)
        yield url, _deploy(url, Path(request.config.cache.mkdir("deploy")))
    finally:
        process.terminate()
        process.wait()


class ChainNode(Node):
    """The same node on a real chain instead of the in-memory one."""

    def __init__(self, net: "Network", path: Path, **env):
        self.settings = load(Settings, {**make_env(path), **net.env, **env})
        self.chain, self.evidence, self.nonce = Chain(net.url, 31337, net.deployment, self.settings.MINER_PRIVATE_KEY.get_secret_value()), net.evidence, 0
        self.models = load_models(self.settings)
        self.start()


class Network:
    def __init__(self, url: str, deployment: str, path: Path):
        self.url, self.deployment, self.path = url, load_deployment(deployment), path
        self.evidence = Evidence()
        self.env = {"RPC_URL": url, "DEPLOYMENTS_JSON": deployment}
        self.operator = self.wallet(OPERATOR_KEY)
        self.buyer = self.wallet(BUYER_KEY)
        self.challenger = self.wallet(OTHER_KEY)
        # The deployed amounts are whatever params.ts says, so every wallet gets what a stake or a bond costs plus enough for the work.
        funds = self.operator.call("MinerRegistry", "requiredStake", 0) + self.operator.call("DisputeManager", "challengeBond") + 1_000 * E18
        for key in (MINER_KEY, BUYER_KEY, OTHER_KEY):
            self.operator.send("InferenceToken", "transfer", self.wallet(key).account.address, funds)

    def wallet(self, key: str) -> Chain:
        return Chain(self.url, 31337, self.deployment, key)

    def rpc(self, method: str, *params):
        r = httpx.post(self.url, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": list(params)}, timeout=30).json()
        assert "error" not in r, r
        return r["result"]

    def advance(self, seconds: int) -> None:
        self.rpc("evm_increaseTime", seconds)
        self.rpc("evm_mine")

    def mine(self, blocks: int) -> None:
        self.rpc("anvil_mine", hex(blocks))

    def miner(self, **env) -> ChainNode:
        m = ChainNode(self, self.path / "miner", **env)
        assert m.worker.register() == "registered"
        return m

    def add_accounts(self) -> None:
        """MinerAccounts.sol came after the first deployments, so it is not part of the deploy script."""
        artifact = _compiled("MinerAccounts")
        w, c = self.operator._w3s[0], self.deployment.contracts
        factory = w.eth.contract(abi=artifact["abi"], bytecode=artifact["bytecode"]["object"])
        names = ("InferenceToken", "MinerRegistry", "SessionEscrow", "ComputeChannel", "DisputeManager")
        tx = factory.constructor(*(to_checksum_address(c[n]) for n in names)).build_transaction({"from": self.operator.account.address, "nonce": w.eth.get_transaction_count(self.operator.account.address)})
        receipt = w.eth.wait_for_transaction_receipt(w.eth.send_raw_transaction(self.operator.account.sign_transaction(tx).raw_transaction))
        raw = json.loads(self.env["DEPLOYMENTS_JSON"])
        raw["contracts"]["MinerAccounts"] = receipt["contractAddress"]
        self.env["DEPLOYMENTS_JSON"] = json.dumps(raw)
        self.deployment = load_deployment(self.env["DEPLOYMENTS_JSON"])

    def open_account(self, key: str = MINER_KEY, owner_key: str = OWNER_KEY) -> Chain:
        """What the website does for the main wallet: approve and open. Returns the owner's wallet."""
        if "MinerAccounts" not in self.deployment.contracts:
            self.add_accounts()
        owner = self.wallet(owner_key)
        stake = owner.call("MinerRegistry", "requiredStake", 0)
        self.operator.send("InferenceToken", "transfer", owner.account.address, stake)
        owner.ensure_allowance("MinerAccounts", stake)
        owner.send("MinerAccounts", "open", Account.from_key(key).address, stake)
        return owner

    def as_owner(self, owner: Chain, account: str, fn: str, *args, abi: str = "MinerAccount") -> None:
        """A call of the owner to the account itself."""
        w = owner._w3s[0]
        call = w.eth.contract(address=to_checksum_address(account), abi=contract_abis()[abi]).functions[fn](*args)
        tx = call.build_transaction({"from": owner.account.address, "nonce": w.eth.get_transaction_count(owner.account.address)})
        assert w.eth.wait_for_transaction_receipt(w.eth.send_raw_transaction(owner.account.sign_transaction(tx).raw_transaction))["status"] == 1

    def balance(self, wallet: Chain) -> int:
        return wallet.call("InferenceToken", "balanceOf", wallet.account.address)

    def _created(self, contract: str, event: str) -> str:
        head = self.buyer.head()
        return [e for _, batch in self.buyer.events(head, head, [contract]) for e in batch if e.name == event][-1].args

    def open_channel(self, miner: ChainNode, deposit: int = 10 * E18) -> str:
        self.buyer.ensure_allowance("ComputeChannel", deposit)
        args = (to_checksum_address(miner.chain.address), p.bytes32(miner.model.model_hash), deposit, self.buyer.now() + 86400)
        self.buyer.send("ComputeChannel", "openChannel", *args)
        return self._created("ComputeChannel", "ChannelOpened")["channelId"]

    def request_session(self, miner: ChainNode, request: dict, fee: int = E18, tokens: int = 200, preferred: str | None = None) -> str:
        self.buyer.ensure_allowance("SessionEscrow", fee)
        terms = (
            p.bytes32(miner.model.model_hash), 60_000, 2 * miner.model.parameters * tokens, False, fee, self.buyer.account.address,
            preferred or to_checksum_address(miner.chain.address), self.buyer.now() + 600, p.bytes32(p.canonical_hash(p.to_wire(request))),
        )
        self.buyer.send("SessionEscrow", "postRequest", terms)
        return self._created("SessionEscrow", "SessionRequested")["sessionId"]

    def serve_channel(self, miner: ChainNode, questions=("What is a miner?", "What is a stake?", "What is 3 plus 4?")) -> str:
        """Opens a channel, serves every question, closes cooperatively. Returns the channel id."""
        work, state = self.open_channel(miner), None
        for q in questions:
            r = miner.turn(q, work=work, state=state)
            assert r.status_code == 200, r.text
            state = miner.sign_state(r.json()["infer"]["nextState"])
        assert miner.client.post(f"/channels/{work}/close", json=state).status_code == 200
        miner.worker.settle_channels()
        assert miner.chain.channel(work).status == "Settled"
        return work


@pytest.fixture
def network_type():
    return Network


@pytest.fixture
def net(anvil, tmp_path, network_type):
    url, deployment = anvil
    snapshot = httpx.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "evm_snapshot", "params": []}).json()["result"]
    n = network_type(url, deployment, tmp_path)
    yield n
    n.rpc("evm_revert", snapshot)
