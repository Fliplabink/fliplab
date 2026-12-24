"""JSON-RPC access shared by the miner node and the auditor."""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from importlib import resources
from typing import Any, Iterable, Sequence

from eth_account import Account
from eth_account.messages import SignableMessage
from eth_utils import to_checksum_address
from web3 import Web3
from web3.exceptions import ContractCustomError, ContractLogicError, Web3Exception

from . import protocol as p
from .config import Deployment

log = logging.getLogger("infer.chain")

CHANNEL_STATUS = ("None", "Open", "Closing", "Settled", "Refunded")
SESSION_STATUS = ("None", "Requested", "Accepted", "Submitted", "Settled", "Refunded", "Cancelled")
DISPUTE_STATUS = ("None", "AwaitingResponse", "Bisecting", "AwaitingVerdict", "VerdictPending", "Resolved")
MINER_STATE = ("None", "Active", "Unstaking", "Ejected")


def without_urls(text: str) -> str:
    """RPC addresses often contain an API key, so no address may reach a log line, a stored note or a reply."""
    return re.sub(r"\b[a-z][a-z0-9+.-]*://\S+", "(address removed)", text, flags=re.IGNORECASE)


def _http_status(e: BaseException | None) -> str:
    status = getattr(getattr(e, "response", None), "status_code", None)
    return f" (HTTP {status})" if isinstance(status, int) else ""


#: What the mining key may do through its account (MinerAccount.allowed). The owner of the account does everything about the stake.
OPERATED = {
    "MinerRegistry": ("updateMiner", "setModel", "removeModel", "heartbeat"), "SessionEscrow": ("accept", "submitResult", "releaseByMiner"),
    "ComputeChannel": ("closeCooperative", "closeByMiner", "challengeClose", "releaseByMiner"), "DisputeManager": ("respond", "startBisection", "bisect"),
}
#: Functions that act for whoever calls them, so they would do nothing for the account or fail.
OWNERS_ONLY = {"MinerRegistry": ("register", "addStake", "requestUnstake", "withdrawStake"), "InferenceToken": ("approve", "transfer", "transferFrom")}


class ChainError(Exception):
    """A transaction or call the chain refused. `name` is the contract's custom error where it is known."""

    def __init__(self, message: str, name: str | None = None):
        super().__init__(without_urls(message))
        self.name = name


@dataclass(frozen=True)
class Channel:
    agent: str
    signer: str
    miner: str
    model_hash: str
    deposit: int
    expiry: int
    status: str
    nonce: int
    cumulative_amount: int
    challenge_ends_at: int


@dataclass(frozen=True)
class Session:
    model_hash: str
    max_latency_ms: int
    flops: int
    confidential: bool
    fee: int
    agent: str
    preferred_miner: str
    accept_deadline: int
    request_commitment: str
    status: str
    miner: str
    signer: str
    accepted_at: int
    submitted_at: int


@dataclass(frozen=True)
class Proof:
    result: p.WorkResult
    miner: str
    agent: str
    signer: str
    submitted_at: int
    challenge_deadline: int
    co_signed: bool
    is_channel: bool


@dataclass(frozen=True)
class Dispute:
    work_id: str
    challenger: str
    miner: str
    agent: str
    turn_index: int
    claim: str
    status: str
    verdict: int
    bond: int
    opened_at: int
    deadline: int
    executable_at: int
    evidence_hash: str
    lo: int
    hi: int


@dataclass(frozen=True)
class Event:
    contract: str
    name: str
    args: dict[str, Any]
    block: int
    log_index: int
    tx_hash: str


class EventReader:
    """Reads new events again for a while. A log query can be answered by a node that lacks the newest blocks, and a
    reorganisation can move an event into a block that was already read; without the overlap both would be lost for good.
    Events handled before are left out, so an event is repeated only after a restart or when it moved to another place."""

    OVERLAP = 200

    def __init__(self, chain: "Chain", contracts: Sequence[str], start_block: int):
        self._chain, self._contracts, self._start = chain, contracts, start_block
        self._seen: dict[tuple[int, int, str], None] = {}

    def read(self, next_block: int, handle) -> Iterable[int]:
        """Calls `handle` for each event, yields the next block to store after each range."""
        start = max(self._start, next_block - self.OVERLAP)
        for covered, events in self._chain.events(start, self._chain.head(), self._contracts):
            for e in events:
                key = (e.block, e.log_index, e.tx_hash)
                if key not in self._seen:
                    handle(e)
                    self._seen[key] = None
            next_block = max(next_block, covered + 1)
            self._seen = {k: None for k in self._seen if k[0] >= next_block - self.OVERLAP}
            yield next_block


def contract_abis() -> dict[str, list]:
    return json.loads((resources.files("infer_sdk") / "abis.json").read_text())


def _plain(v: Any) -> Any:
    if isinstance(v, (bytes, bytearray)):
        return "0x" + bytes(v).hex()
    if isinstance(v, str) and len(v) == 42 and v.startswith("0x"):
        return v.lower()
    if isinstance(v, (list, tuple)):
        return [_plain(x) for x in v]
    return v


class Chain:
    def __init__(self, rpc_url: str, chain_id: int, deployment: Deployment, private_key: str | None = None, fallback_url: str | None = None):
        self.chain_id = chain_id
        self.addresses = {k: v.lower() for k, v in deployment.contracts.items()}
        self._urls = [u for u in (rpc_url, fallback_url) if u]
        self._w3s = [Web3(Web3.HTTPProvider(u, request_kwargs={"timeout": 20})) for u in self._urls]
        abis = contract_abis()
        self._account_abi = abis.get("MinerAccount") if "MinerAccounts" in self.addresses else None
        self._abis = {n: abis[n] for n in self.addresses if n in abis}
        self._contracts = [{n: w.eth.contract(address=to_checksum_address(self.addresses[n]), abi=a) for n, a in self._abis.items()} for w in self._w3s]
        self._errors = {
            Web3.keccak(text=f"{e['name']}({','.join(self._type(i) for i in e['inputs'])})")[:4].hex(): e["name"]
            for a in [*self._abis.values(), self._account_abi or []] for e in a if e["type"] == "error"
        }
        self._events = {}
        for n, a in self._abis.items():
            for e in a:
                if e["type"] == "event":
                    topic = Web3.keccak(text=f"{e['name']}({','.join(self._type(i) for i in e['inputs'])})").hex()
                    self._events[(self.addresses[n], topic.removeprefix("0x"))] = (n, e["name"])
        self.account = Account.from_key(private_key) if private_key else None  # signs and pays the network's fees
        self.owner: str | None = None  # the wallet that owns the stake, when it is not this key. See use_owner()
        self._tx_lock = threading.Lock()

    @staticmethod
    def _type(i: dict) -> str:
        if i["type"].startswith("tuple"):
            return f"({','.join(Chain._type(c) for c in i['components'])}){i['type'][5:]}"
        return i["type"]

    @property
    def sender(self) -> str:
        """Address of the key."""
        if not self.account:
            raise ChainError("no signing key configured")
        return self.account.address.lower()

    @property
    def address(self) -> str:
        """Who this is in every contract, signature and record: the account of the owner if there is one, else the key itself."""
        return self.addresses["MinerAccount"] if self.owner else self.sender

    @property
    def key(self) -> bytes:
        if not self.account:
            raise ChainError("no signing key configured")
        return bytes(self.account.key)

    def account_of(self, owner: str) -> str | None:
        """The account in which `owner` has authorized this key."""
        if not self._account_abi or "MinerAccounts" not in self._abis:
            raise ChainError("this network has no contract for miner accounts, so OWNER_WALLET cannot be used")
        if owner.lower() == self.sender:
            raise ChainError("OWNER_WALLET is the address of the mining key. It must be another wallet, whose key is not on this machine")
        account = self.call("MinerAccounts", "accountOf", to_checksum_address(owner), self.account.address).lower()
        return None if account == p.ZERO_ADDRESS else account

    def use_owner(self, owner: str) -> None:
        """From now on this key works for the account that `owner` has opened for it."""
        account = self.account_of(owner)
        if account is None:
            raise ChainError(f"the wallet {owner} has not authorized the mining key {self.sender}, or it has replaced it by another one")
        for w, contracts in zip(self._w3s, self._contracts):
            contracts["MinerAccount"] = w.eth.contract(address=to_checksum_address(account), abi=self._account_abi)
        self.addresses["MinerAccount"], self.owner = account, owner.lower()

    def replaced(self) -> bool:
        """Whether the owner has authorized another key since. Then nothing this key signs or sends counts any more."""
        return self.owner is not None and self.call("MinerAccount", "operator").lower() != self.sender

    def ctx(self, contract: str) -> p.Eip712Context:
        return p.Eip712Context(self.chain_id, self.addresses[contract])

    def _with_fallback(self, fn):
        last: Exception | None = None
        for i in range(len(self._w3s)):
            try:
                return fn(self._w3s[i], self._contracts[i])
            except (ContractLogicError, ContractCustomError):
                raise
            except (Web3Exception, OSError, ValueError) as e:
                last = e
        raise ChainError(f"RPC request failed: {type(last).__name__}{_http_status(last)}") from None

    def check_chain_id(self) -> None:
        actual = self._with_fallback(lambda w, _: w.eth.chain_id)
        if actual != self.chain_id:
            raise ChainError(f"RPC_URL serves chain {actual}, expected {self.chain_id}")

    # --- reads -------------------------------------------------------------------------------------------------------
    def call(self, contract: str, fn: str, *args: Any) -> Any:
        try:
            return self._with_fallback(lambda _, c: c[contract].functions[fn](*args).call())
        except (ContractLogicError, ContractCustomError) as e:
            raise self._decode(e, f"{contract}.{fn}") from None

    def head(self) -> int:
        return self._with_fallback(lambda w, _: w.eth.block_number)

    def now(self) -> int:
        """Time of the latest block: contract deadlines follow the chain, not this machine's clock."""
        return self._with_fallback(lambda w, _: w.eth.get_block("latest")["timestamp"])

    def block_hash(self, number: int) -> str:
        return "0x" + self._with_fallback(lambda w, _: bytes(w.eth.get_block(number)["hash"])).hex()

    def block_time(self, number: int) -> int:
        return self._with_fallback(lambda w, _: w.eth.get_block(number)["timestamp"])

    def channel(self, work_id: str) -> Channel | None:
        r = self.call("ComputeChannel", "channelOf", p.bytes32(work_id))
        if r[6] == 0:
            return None
        return Channel(r[0].lower(), r[1].lower(), r[2].lower(), p.to_hex(r[3]), r[4], r[5], CHANNEL_STATUS[r[6]], r[7], r[8], r[9])

    def session(self, work_id: str) -> Session | None:
        q, status, miner, signer, accepted, submitted = self.call("SessionEscrow", "sessionOf", p.bytes32(work_id))
        if status == 0:
            return None
        return Session(
            p.to_hex(q[0]), q[1], q[2], q[3], q[4], q[5].lower(), q[6].lower(), q[7], p.to_hex(q[8]),
            SESSION_STATUS[status], miner.lower(), signer.lower(), accepted, submitted,
        )

    def proof(self, work_id: str) -> Proof | None:
        r = self.call("ProofRegistry", "proofOf", p.bytes32(work_id))
        if r[4] == 0:
            return None
        w = r[0]
        return Proof(
            p.WorkResult(p.to_hex(w[0]), p.to_hex(w[1]), p.to_hex(w[2]), w[3], w[4], w[5], w[6]),
            r[1].lower(), r[2].lower(), r[3].lower(), r[4], r[5], r[6], r[7],
        )

    def dispute(self, dispute_id: str) -> Dispute:
        r = self.call("DisputeManager", "disputeOf", p.bytes32(dispute_id))
        return Dispute(
            p.to_hex(r[0]), r[1].lower(), r[2].lower(), r[3].lower(), r[4], p.CLAIMS[r[5]], DISPUTE_STATUS[r[6]], r[7], r[8],
            r[9], r[10], r[11], p.to_hex(r[12]), r[13], r[14],
        )

    def model_hash_of(self, work_id: str) -> str | None:
        if c := self.channel(work_id):
            return c.model_hash
        s = self.session(work_id)
        return s.model_hash if s else None

    def events(self, start: int, end: int, contracts: Sequence[str]) -> Iterable[tuple[int, list[Event]]]:
        """Yields (last block covered, events). The range shrinks when the provider refuses it."""
        step = 10_000
        addresses = [to_checksum_address(self.addresses[c]) for c in contracts]
        while start <= end:
            to = min(end, start + step - 1)
            try:
                logs = self._with_fallback(lambda w, _: w.eth.get_logs({"address": addresses, "fromBlock": start, "toBlock": to}))
            except ChainError:
                if step <= 16:
                    raise
                step //= 4
                continue
            out = []
            for entry in logs:
                key = (entry["address"].lower(), entry["topics"][0].hex().removeprefix("0x"))
                if key not in self._events:
                    continue
                contract, name = self._events[key]
                try:
                    data = self._contracts[0][contract].events[name]().process_log(entry)
                except UnicodeDecodeError:
                    # Anyone can put a broken text into an event. It must not stop the reader for good.
                    log.warning("skipped %s in block %s: its text is not UTF-8", name, entry["blockNumber"])
                    continue
                out.append(Event(contract, name, {k: _plain(v) for k, v in data["args"].items()}, entry["blockNumber"], entry["logIndex"], "0x" + bytes(entry["transactionHash"]).hex()))
            yield to, out
            start = to + 1

    # --- signatures ----------------------------------------------------------------------------------------------------
    def verify_signature(self, signer: str, message: SignableMessage, signature: str) -> bool:
        """EOA signatures are checked locally, contract signers through ERC-1271."""
        try:
            raw = p.to_bytes(signature)
        except ValueError:
            return False
        try:
            if len(raw) == 65 and p.recover(message, raw) == signer.lower():
                return True
        except Exception:  # noqa: BLE001 - eth-keys raises several unrelated types for malformed signatures
            pass
        return self.verify_contract_signature(signer, message, raw)

    def verify_contract_signature(self, signer: str, message: SignableMessage, raw: bytes) -> bool:
        address = to_checksum_address(signer)
        if not self._with_fallback(lambda w, _: bytes(w.eth.get_code(address))):
            return False
        abi = [{"type": "function", "name": "isValidSignature", "stateMutability": "view", "inputs": [{"name": "h", "type": "bytes32"}, {"name": "s", "type": "bytes"}], "outputs": [{"name": "", "type": "bytes4"}]}]
        try:
            magic = self._with_fallback(lambda w, _: w.eth.contract(address=address, abi=abi).functions.isValidSignature(p.bytes32(p.digest(message)), raw).call())
        except (ContractLogicError, ContractCustomError, ChainError):
            return False
        return bytes(magic) == bytes.fromhex("1626ba7e")

    # --- writes --------------------------------------------------------------------------------------------------------
    def _decode(self, e: Exception, what: str) -> ChainError:
        data = getattr(e, "data", None)
        text = data if isinstance(data, str) else str(e.args[0]) if e.args else ""
        name = self._errors.get(text[2:10]) if text.startswith("0x") else None
        return ChainError(f"{what} reverted: {name or getattr(e, 'message', None) or 'unknown reason'}", name)

    def send(self, contract: str, fn: str, *args: Any) -> str:
        """Simulates, signs, sends and waits for one block. Returns the transaction hash."""
        what = f"{contract}.{fn}"
        with self._tx_lock:
            w, c = self._w3s[0], self._contracts[0]
            func = c[contract].functions[fn](*args)
            if self.owner and fn in OWNERS_ONLY.get(contract, ()):
                raise ChainError(f"{what} is for the owner of the stake, not for the mining key")
            if self.owner and fn in OPERATED.get(contract, ()):
                func = c["MinerAccount"].functions.execute(func.address, func._encode_transaction_data())
            try:
                gas = func.estimate_gas({"from": self.account.address})
                tx = func.build_transaction({
                    "from": self.account.address, "gas": gas * 5 // 4, "chainId": self.chain_id,
                    "nonce": w.eth.get_transaction_count(self.account.address, "pending"),
                })
                tx_hash = w.eth.send_raw_transaction(self.account.sign_transaction(tx).raw_transaction)
                receipt = w.eth.wait_for_transaction_receipt(tx_hash, timeout=120, poll_latency=0.2)
            except (ContractLogicError, ContractCustomError) as e:
                raise self._decode(e, what) from None
            except (Web3Exception, OSError, ValueError) as e:
                raise ChainError(f"{what} could not be sent: {type(e).__name__}{_http_status(e)}") from None
        if receipt["status"] != 1:
            raise ChainError(f"{what} failed in transaction 0x{bytes(tx_hash).hex()}")
        log.info("%s confirmed in block %s", what, receipt["blockNumber"])
        return "0x" + bytes(tx_hash).hex()

    def ensure_allowance(self, spender_contract: str, amount: int) -> None:
        spender = to_checksum_address(self.addresses[spender_contract])
        if self.call("InferenceToken", "allowance", self.account.address, spender) < amount:
            self.send("InferenceToken", "approve", spender, amount)


class Ticker:
    """Runs named jobs in one background thread, each at its own interval. A failing job never stops the others."""

    def __init__(self, name: str):
        self._jobs: list[list] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name=name, daemon=True)
        self.errors: dict[str, str] = {}
        self.last_ok: dict[str, float] = {}

    def every(self, seconds: float, name: str, fn) -> None:
        self._jobs.append([seconds, name, fn, 0.0])

    def run_once(self) -> None:
        for job in self._jobs:
            self._attempt(job)

    def _attempt(self, job: list) -> None:
        _, name, fn, _ = job
        try:
            fn()
            self.errors.pop(name, None)
            self.last_ok[name] = time.time()
        except Exception as e:  # noqa: BLE001 - one failing job must not end the loop
            message = str(e) if isinstance(e, ChainError) else without_urls(f"{type(e).__name__}: {e}")
            if self.errors.get(name) != message:
                log.warning("%s: %s", name, message)
            self.errors[name] = message

    def public_errors(self) -> dict[str, str]:
        """For /health: which jobs fail, without the details, which are in the log."""
        return {name: "failing, see the log of this service" for name in list(self.errors)}

    def _run(self) -> None:
        while not self._stop.is_set():
            for job in self._jobs:
                if self._stop.is_set():
                    return
                if time.monotonic() >= job[3]:
                    self._attempt(job)
                    job[3] = time.monotonic() + job[0]
            self._stop.wait(0.2)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout=30)
