"""On-chain actions, the counterpart of InferClient in the TypeScript SDK. Every write is simulated before it is sent."""

from __future__ import annotations

import json
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from eth_account import Account
from eth_account.messages import SignableMessage
from eth_account.signers.local import LocalAccount
from eth_utils import to_checksum_address
from web3 import HTTPProvider, Web3
from web3.exceptions import BadFunctionCallOutput, ContractCustomError, ContractLogicError
from web3.logs import DISCARD

from . import encoding as enc
from .encoding import ChannelState, Eip712Context, EvidenceReport, TranscriptEntry, WorkResult, ZERO_ADDRESS, bytes32, digest, signed_by_key, to_bytes
from .errors import ContractError, InferError, contract_abis, decode_revert
from .http import fetch_evidence

CHANNEL_STATUS = ("None", "Open", "Closing", "Settled", "Refunded")
SESSION_STATUS = ("None", "Requested", "Accepted", "Submitted", "Settled", "Refunded", "Cancelled")
DISPUTE_STATUS = ("None", "AwaitingResponse", "Bisecting", "AwaitingVerdict", "VerdictPending", "Resolved")
MINER_STATE = ("None", "Active", "Unstaking", "Ejected")
CLAIMS = ("WrongModel", "BadFingerprint", "BadTranscript", "EvidenceUnavailable", "FailedAudit")
VERDICTS = ("None", "Fraud", "Frivolous")
TIERS = ("SOFT", "HARD")
DEAL_STATE = ("none", "locked", "claimed", "refunded")


def load_deployment(source: str | Path | Mapping[str, Any]) -> dict[str, Any]:
    """Accepts a file path, JSON text or the parsed object of deployments/<chainId>.json."""
    if isinstance(source, Mapping):
        d = dict(source)
    else:
        text = str(source)
        d = json.loads(text if text.lstrip().startswith("{") else Path(text).read_text("utf-8"))
    if not isinstance(d.get("chainId"), int) or not isinstance(d.get("contracts"), Mapping):
        raise InferError("bad_deployment", "The deployment file is not valid")
    return d


@dataclass(frozen=True)
class Tx:
    hash: str
    receipt: Any


def _plain(v: Any) -> Any:
    if isinstance(v, (bytes, bytearray)):
        return "0x" + bytes(v).hex()
    if isinstance(v, (list, tuple)):
        return [_plain(x) for x in v]
    return v


class Contracts:
    def __init__(self, *, rpc_url: str, deployment: Any, account: LocalAccount | str | None = None, timeout: float = 20):
        self.deployment = load_deployment(deployment)
        self.chain_id: int = self.deployment["chainId"]
        self.w3 = Web3(HTTPProvider(rpc_url, request_kwargs={"timeout": timeout}))
        self._account: LocalAccount | None = Account.from_key(account) if isinstance(account, str) else account
        abis = contract_abis()
        self._c = {n: self.w3.eth.contract(address=to_checksum_address(a), abi=abis[n]) for n, a in self.deployment["contracts"].items() if n in abis}
        self._checked = False

    def address(self, name: str) -> str:
        return self._c[name].address

    def ctx(self, name: str) -> Eip712Context:
        return Eip712Context(self.chain_id, self.address(name))

    @property
    def account(self) -> LocalAccount:
        if self._account is None:
            raise InferError("no_wallet", "Load a key first")
        return self._account

    def _check_chain(self) -> None:
        if not self._checked:
            actual = self.w3.eth.chain_id
            if actual != self.chain_id:
                raise InferError("wrong_chain", f"The node is on chain {actual}, the deployment is for chain {self.chain_id}")
            self._checked = True

    def read(self, name: str, fn: str, *args: Any) -> Any:
        self._check_chain()
        try:
            return self._c[name].get_function_by_name(fn)(*args).call()
        except (ContractCustomError, ContractLogicError) as e:
            raise self._decode(e) from e

    def signed_by(self, signer: str, message: SignableMessage, signature: str) -> bool:
        """A key's signature is checked here. A miner that is a contract, so that its stake belongs to another wallet, is asked (ERC-1271)."""
        try:
            raw = to_bytes(signature)
        except ValueError:
            return False
        if signed_by_key(message, raw, signer):
            return True
        abi = [{"type": "function", "name": "isValidSignature", "stateMutability": "view", "inputs": [{"name": "h", "type": "bytes32"}, {"name": "s", "type": "bytes"}], "outputs": [{"name": "", "type": "bytes4"}]}]
        address = to_checksum_address(signer)
        if not self.w3.eth.get_code(address):
            return False
        try:
            return bytes(self.w3.eth.contract(address=address, abi=abi).functions.isValidSignature(to_bytes(digest(message)), raw).call()) == bytes.fromhex("1626ba7e")
        except (ContractCustomError, ContractLogicError, BadFunctionCallOutput):
            return False

    def write(self, name: str, fn: str, *args: Any) -> Tx:
        return self._send(self._c[name].get_function_by_name(fn)(*args))

    def can_write(self, name: str, fn: str, *args: Any) -> bool:
        try:
            self._c[name].get_function_by_name(fn)(*args).call({"from": self.account.address})
            return True
        except (ContractCustomError, ContractLogicError):
            return False

    def _send(self, call: Any) -> Tx:
        self._check_chain()
        sender = self.account.address
        try:
            call.call({"from": sender})
            tx = call.build_transaction({"from": sender, "nonce": self.w3.eth.get_transaction_count(sender, "pending"), "chainId": self.chain_id})
        except (ContractCustomError, ContractLogicError) as e:
            raise self._decode(e) from e
        sent = self.w3.eth.send_raw_transaction(self.account.sign_transaction(tx).raw_transaction)
        receipt = self.w3.eth.wait_for_transaction_receipt(sent)
        if receipt["status"] != 1:
            raise InferError("reverted", f"Transaction 0x{bytes(sent).hex()} was mined but failed. Nothing changed except the gas spent.")
        return Tx("0x" + bytes(sent).hex(), receipt)

    @staticmethod
    def _decode(e: Exception) -> ContractError:
        data = getattr(e, "data", None)
        if not isinstance(data, (str, bytes)) and e.args:
            data = e.args[0]
        return decode_revert(data)

    def event(self, name: str, event: str, receipt: Any) -> dict[str, Any]:
        for log in self._c[name].events[event]().process_receipt(receipt, errors=DISCARD):
            if log["address"] == self.address(name):
                return {k: _plain(v) for k, v in log["args"].items()}
        raise InferError("missing_event", f"The transaction did not emit {event}")

    def _erc20(self, token: str) -> Any:
        return self.w3.eth.contract(address=to_checksum_address(token), abi=contract_abis()["InferenceToken"])

    def approve(self, token: str, spender: str, amount: int) -> Tx | None:
        """Approves exactly `amount` when the current allowance is lower."""
        c = self._erc20(token)
        if c.functions.allowance(self.account.address, to_checksum_address(spender)).call() >= amount:
            return None
        return self._send(c.functions.approve(to_checksum_address(spender), amount))

    def approve_token(self, spender: str, amount: int) -> Tx | None:
        return self.approve(self.address("InferenceToken"), self.address(spender), amount)

    def token_balance(self, owner: str, token: str | None = None) -> int:
        return self._erc20(token or self.address("InferenceToken")).functions.balanceOf(to_checksum_address(owner)).call()

    def transfer_token(self, to: str, amount: int) -> Tx:
        return self._send(self._erc20(self.address("InferenceToken")).functions.transfer(to_checksum_address(to), amount))


class _Group:
    def __init__(self, c: Contracts):
        self.c = c


def _addr(a: str) -> str:
    return to_checksum_address(a)


class Token(_Group):
    def balance_of(self, owner: str) -> int:
        return self.c.token_balance(owner)

    def transfer(self, to: str, amount: int) -> Tx:
        return self.c.transfer_token(to, amount)


class Registry(_Group):
    """Listings are dicts: modelHash, modelId, priceInPerM, priceOutPerM."""

    @staticmethod
    def _listing(m: Mapping[str, Any]) -> tuple:
        return (bytes32(m["modelHash"]), m["modelId"], int(m["priceInPerM"]), int(m["priceOutPerM"]))

    def register(self, *, endpoint: str, models: Sequence[Mapping[str, Any]], tier: str, capacity_gn: int, stake: int) -> Tx:
        self.c.approve_token("MinerRegistry", stake)
        return self.c.write("MinerRegistry", "register", endpoint, [self._listing(m) for m in models], TIERS.index(tier), capacity_gn, stake)

    def update(self, endpoint: str, capacity_gn: int) -> Tx:
        return self.c.write("MinerRegistry", "updateMiner", endpoint, capacity_gn)

    def set_model(self, listing: Mapping[str, Any]) -> Tx:
        return self.c.write("MinerRegistry", "setModel", self._listing(listing))

    def remove_model(self, model_hash: str) -> Tx:
        return self.c.write("MinerRegistry", "removeModel", bytes32(model_hash))

    def add_stake(self, amount: int) -> Tx:
        self.c.approve_token("MinerRegistry", amount)
        return self.c.write("MinerRegistry", "addStake", amount)

    def heartbeat(self, load: int) -> Tx:
        return self.c.write("MinerRegistry", "heartbeat", load)

    def request_unstake(self) -> Tx:
        return self.c.write("MinerRegistry", "requestUnstake")

    def withdraw_stake(self) -> Tx:
        return self.c.write("MinerRegistry", "withdrawStake")

    def required_stake(self, capacity_gn: int) -> int:
        return self.c.read("MinerRegistry", "requiredStake", capacity_gn)

    def models(self, miner: str) -> list[dict[str, Any]]:
        rows = self.c.read("MinerRegistry", "modelsOf", _addr(miner))
        return [dict(zip(("modelHash", "modelId", "priceInPerM", "priceOutPerM"), _plain(r))) for r in rows]

    def get(self, miner: str) -> dict[str, Any]:
        def r(fn: str) -> Any:
            return self.c.read("MinerRegistry", fn, _addr(miner))

        capacity, load, last_seen = r("capacityOf")
        return {
            "address": miner, "state": MINER_STATE[r("stateOf")], "tier": TIERS[r("tierOf")], "endpoint": r("endpointOf"), "stake": r("stakeOf"), "models": self.models(miner),
            "frozen": r("isFrozen"), "active": r("isActiveMiner"), "capacityGn": capacity, "load": load, "lastSeen": last_seen,
            "lockedExposure": r("lockedExposureOf"), "activeWork": r("activeWorkOf"),
        }


class Verifiers(_Group):
    def register(self, signing_key: str, stake: int) -> Tx:
        self.c.approve_token("VerifierRegistry", stake)
        return self.c.write("VerifierRegistry", "register", _addr(signing_key), stake)

    def rotate_signing_key(self, signing_key: str) -> Tx:
        return self.c.write("VerifierRegistry", "rotateSigningKey", _addr(signing_key))

    def request_unstake(self) -> Tx:
        return self.c.write("VerifierRegistry", "requestUnstake")

    def withdraw_stake(self) -> Tx:
        return self.c.write("VerifierRegistry", "withdrawStake")

    def claim_fees(self) -> Tx:
        return self.c.write("VerifierRegistry", "claimFees")

    def active_count(self) -> int:
        return self.c.read("VerifierRegistry", "activeVerifierCount")

    def is_operator_adjudicated(self) -> bool:
        return self.c.read("VerifierRegistry", "isOperatorAdjudicated")


class Sessions(_Group):
    def request(
        self, *, model_hash: str, max_latency_ms: int, flops: int, fee: int, accept_deadline: int, request_commitment: str,
        confidential: bool = False, preferred_miner: str = ZERO_ADDRESS, owner: str | None = None,
    ) -> tuple[Tx, str]:
        """Pays from the wallet, or from `owner`'s SpendVault balance when `owner` is given. Returns (tx, session id)."""
        agent = _addr(owner or self.c.account.address)
        req = (bytes32(model_hash), max_latency_ms, flops, confidential, fee, agent, _addr(preferred_miner), accept_deadline, bytes32(request_commitment))
        if owner:
            tx = self.c.write("SpendVault", "postRequest", agent, req)
        else:
            self.c.approve_token("SessionEscrow", fee)
            tx = self.c.write("SessionEscrow", "postRequest", req)
        return tx, self.c.event("SessionEscrow", "SessionRequested", tx.receipt)["sessionId"]

    def accept(self, session_id: str) -> Tx:
        return self.c.write("SessionEscrow", "accept", bytes32(session_id))

    def submit_result(self, session_id: str, result: WorkResult, agent_sig: str, miner_sig: str) -> Tx:
        return self.c.write("SessionEscrow", "submitResult", bytes32(session_id), result.as_tuple(), enc.to_bytes(agent_sig), enc.to_bytes(miner_sig))

    def confirm(self, session_id: str) -> Tx:
        return self.c.write("SessionEscrow", "confirm", bytes32(session_id))

    def finalize(self, session_id: str) -> Tx:
        return self.c.write("SessionEscrow", "finalize", bytes32(session_id))

    def timeout(self, session_id: str) -> Tx:
        return self.c.write("SessionEscrow", "timeout", bytes32(session_id))

    def cancel(self, session_id: str) -> Tx:
        return self.c.write("SessionEscrow", "cancel", bytes32(session_id))

    def get(self, session_id: str) -> dict[str, Any]:
        req, status, miner, signer, accepted_at, submitted_at = self.c.read("SessionEscrow", "sessionOf", bytes32(session_id))
        keys = ("modelHash", "maxLatencyMs", "flops", "confidential", "fee", "agent", "preferredMiner", "acceptDeadline", "requestCommitment")
        return {"request": dict(zip(keys, _plain(req))), "status": SESSION_STATUS[status], "miner": miner, "signer": signer, "acceptedAt": accepted_at, "submittedAt": submitted_at}


class Channels(_Group):
    def open(self, *, miner: str, model_hash: str, deposit: int, expiry: int, owner: str | None = None) -> tuple[Tx, str]:
        """Pays from the wallet, or from `owner`'s SpendVault balance. Returns (tx, channel id)."""
        if owner:
            tx = self.c.write("SpendVault", "openChannel", _addr(owner), _addr(miner), bytes32(model_hash), deposit, expiry)
        else:
            self.c.approve_token("ComputeChannel", deposit)
            tx = self.c.write("ComputeChannel", "openChannel", _addr(miner), bytes32(model_hash), deposit, expiry)
        return tx, self.c.event("ComputeChannel", "ChannelOpened", tx.receipt)["channelId"]

    def top_up(self, channel_id: str, amount: int, owner: str | None = None) -> Tx:
        if owner:
            return self.c.write("SpendVault", "topUpChannel", _addr(owner), bytes32(channel_id), amount)
        self.c.approve_token("ComputeChannel", amount)
        return self.c.write("ComputeChannel", "topUp", bytes32(channel_id), amount)

    def close_cooperative(self, state: ChannelState, result: WorkResult, agent_sig: str, miner_sig: str) -> Tx:
        return self.c.write("ComputeChannel", "closeCooperative", state.as_tuple(), result.as_tuple(), enc.to_bytes(agent_sig), enc.to_bytes(miner_sig))

    def close_by_miner(self, state: ChannelState, result: WorkResult, agent_sig: str) -> Tx:
        return self.c.write("ComputeChannel", "closeByMiner", state.as_tuple(), result.as_tuple(), enc.to_bytes(agent_sig))

    def close_by_agent(self, channel_id: str) -> Tx:
        return self.c.write("ComputeChannel", "closeByAgent", bytes32(channel_id))

    def challenge(self, state: ChannelState, result: WorkResult, agent_sig: str) -> Tx:
        return self.c.write("ComputeChannel", "challengeClose", state.as_tuple(), result.as_tuple(), enc.to_bytes(agent_sig))

    def finalize(self, channel_id: str) -> Tx:
        return self.c.write("ComputeChannel", "finalizeClose", bytes32(channel_id))

    def release(self, channel_id: str) -> Tx:
        return self.c.write("ComputeChannel", "releaseByMiner", bytes32(channel_id))

    def expire(self, channel_id: str) -> Tx:
        return self.c.write("ComputeChannel", "expire", bytes32(channel_id))

    def get(self, channel_id: str) -> dict[str, Any]:
        keys = ("agent", "signer", "miner", "modelHash", "deposit", "expiry", "status", "nonce", "cumulativeAmount", "challengeEndsAt")
        d = dict(zip(keys, _plain(self.c.read("ComputeChannel", "channelOf", bytes32(channel_id)))))
        return {**d, "status": CHANNEL_STATUS[d["status"]]}


class Proofs(_Group):
    evidence_url: str | None = None

    def exists(self, work_id: str) -> bool:
        return self.c.read("ProofRegistry", "exists", bytes32(work_id))

    def get(self, work_id: str) -> dict[str, Any]:
        r, miner, agent, signer, submitted, deadline, co_signed, is_channel = self.c.read("ProofRegistry", "proofOf", bytes32(work_id))
        r = _plain(r)
        return {"result": WorkResult(*r), "miner": miner, "agent": agent, "signer": signer, "submittedAt": submitted, "challengeDeadline": deadline, "coSigned": co_signed, "isChannel": is_channel}

    def verify_entry(self, work_id: str, entry: TranscriptEntry, proof: Sequence[str]) -> bool:
        return self.c.read("ProofRegistry", "verifyEntry", bytes32(work_id), entry.as_tuple(), [bytes32(p) for p in proof])

    def check_evidence(self, work_id: str, base_url: str | None = None) -> EvidenceReport:
        """Downloads the evidence and compares every hash with the chain. Does not re-run the model."""
        url = base_url or self.evidence_url
        if not url:
            raise InferError("no_evidence_url", "Set evidence_url to download evidence")
        p = self.get(work_id)
        if p["submittedAt"] == 0:
            raise InferError("unknown_work", "No finished work is recorded with this id")
        data = fetch_evidence(url, p["result"].evidence_hash)
        return enc.verify_evidence(data, result=p["result"], work_id=work_id, miner=p["miner"], agent=p["agent"])


class Earnings(_Group):
    def get(self, work_id: str) -> dict[str, Any]:
        keys = ("miner", "agent", "gross", "held", "releasableAt", "frozen", "withdrawn", "refunded")
        return dict(zip(keys, self.c.read("EarningsVault", "earningOf", bytes32(work_id))))

    def withdraw(self, work_id: str) -> Tx:
        return self.c.write("EarningsVault", "withdraw", bytes32(work_id))

    def withdraw_many(self, work_ids: Sequence[str]) -> Tx:
        return self.c.write("EarningsVault", "withdrawMany", [bytes32(w) for w in work_ids])


class Disputes(_Group):
    def bond(self) -> int:
        return self.c.read("DisputeManager", "challengeBond")

    def active_for(self, work_id: str) -> str:
        return _plain(self.c.read("DisputeManager", "activeDisputeOf", bytes32(work_id)))

    def open(self, *, work_id: str, turn_index: int, claim: str, bond: int | None = None) -> tuple[Tx, str]:
        """Without `bond`, tries the free path first (paying buyer, active verifier), then posts the full bond."""
        args = (bytes32(work_id), turn_index, CLAIMS.index(claim))
        if bond is None:
            bond = 0 if self.c.can_write("DisputeManager", "openDispute", *args, 0) else self.bond()
        if bond:
            self.c.approve_token("DisputeManager", bond)
        tx = self.c.write("DisputeManager", "openDispute", *args, bond)
        return tx, self.c.event("DisputeManager", "DisputeOpened", tx.receipt)["disputeId"]

    def respond(self, dispute_id: str, entry: TranscriptEntry, proof: Sequence[str], miner_key: str | bytes) -> Tx:
        sig = enc.sign(enc.transcript_leaf_message(self.c.ctx("DisputeManager"), entry.leaf()), miner_key)
        return self.c.write("DisputeManager", "respond", bytes32(dispute_id), entry.as_tuple(), [bytes32(p) for p in proof], enc.to_bytes(sig))

    def start_bisection(self, dispute_id: str) -> Tx:
        return self.c.write("DisputeManager", "startBisection", bytes32(dispute_id))

    def bisect(self, dispute_id: str, mid_commitment: str) -> Tx:
        return self.c.write("DisputeManager", "bisect", bytes32(dispute_id), bytes32(mid_commitment))

    def resolve_timeout(self, dispute_id: str) -> Tx:
        return self.c.write("DisputeManager", "resolveTimeout", bytes32(dispute_id))

    def resolve_unavailable(self, dispute_id: str) -> Tx:
        return self.c.write("DisputeManager", "resolveUnavailable", bytes32(dispute_id))

    def execute(self, dispute_id: str) -> Tx:
        return self.c.write("DisputeManager", "execute", bytes32(dispute_id))

    def get(self, dispute_id: str) -> dict[str, Any]:
        keys = ("workId", "challenger", "miner", "agent", "turnIndex", "claim", "status", "verdict", "bond", "openedAt", "deadline", "executableAt", "evidenceHash", "lo", "hi")
        d = dict(zip(keys, _plain(self.c.read("DisputeManager", "disputeOf", bytes32(dispute_id)))))
        return {**d, "claim": CLAIMS[d["claim"]], "status": DISPUTE_STATUS[d["status"]], "verdict": VERDICTS[d["verdict"]]}


class Staking(_Group):
    def stake(self, amount: int) -> Tx:
        self.c.approve_token("StakingPool", amount)
        return self.c.write("StakingPool", "stake", amount)

    def request_unstake(self, amount: int) -> Tx:
        return self.c.write("StakingPool", "requestUnstake", amount)

    def withdraw(self) -> Tx:
        return self.c.write("StakingPool", "withdraw")

    def claim(self) -> Tx:
        return self.c.write("StakingPool", "claim")

    def get(self, account: str) -> dict[str, int]:
        a = _addr(account)
        pending, at = self.c.read("StakingPool", "pendingUnstakeOf", a)
        return {
            "staked": self.c.read("StakingPool", "stakedOf", a), "earned": self.c.read("StakingPool", "earned", a),
            "pendingUnstake": pending, "withdrawableAt": at, "totalStaked": self.c.read("StakingPool", "totalStaked"),
        }


class Rewards(_Group):
    def fund(self, amount: int) -> Tx:
        self.c.approve_token("RewardReserve", amount)
        return self.c.write("RewardReserve", "fund", amount)

    def release(self) -> Tx:
        return self.c.write("RewardReserve", "release")

    def claim(self, *, epoch: int, account: str, amount: int, proof: Sequence[str]) -> Tx:
        return self.c.write("RewardReserve", "claim", epoch, _addr(account), amount, [bytes32(p) for p in proof])

    def is_claimed(self, epoch: int, account: str) -> bool:
        return self.c.read("RewardReserve", "claimed", epoch, _addr(account))

    def root_of(self, epoch: int) -> dict[str, Any]:
        return dict(zip(("root", "total", "claimableAt", "cancelled"), _plain(self.c.read("RewardReserve", "rootOf", epoch))))

    def overview(self) -> dict[str, int]:
        return {k: self.c.read("RewardReserve", k) for k in ("reserveBalance", "currentEra", "currentDailyRelease", "totalReleased", "currentEpoch", "epochBudget")}


class SpendVault(_Group):
    def deposit(self, amount: int) -> Tx:
        self.c.approve_token("SpendVault", amount)
        return self.c.write("SpendVault", "deposit", amount)

    def withdraw(self, amount: int) -> Tx:
        return self.c.write("SpendVault", "withdraw", amount)

    def set_delegate(
        self, delegate: str, *, total_budget: int, per_channel_cap: int, per_day_cap: int, expiry: int,
        miners: Sequence[str] | None = None, models: Sequence[str] | None = None,
    ) -> Tx:
        """None for `miners` / `models` allows any."""
        limits = (total_budget, per_channel_cap, per_day_cap, expiry, miners is None, models is None)
        return self.c.write("SpendVault", "setDelegate", _addr(delegate), limits, [_addr(m) for m in miners or ()], [bytes32(m) for m in models or ()])

    def revoke_delegate(self, delegate: str) -> Tx:
        return self.c.write("SpendVault", "revokeDelegate", _addr(delegate))

    def balance_of(self, owner: str) -> int:
        return self.c.read("SpendVault", "balanceOf", _addr(owner))

    def remaining(self, owner: str, delegate: str) -> int:
        return self.c.read("SpendVault", "remaining", _addr(owner), _addr(delegate))

    def limits_of(self, owner: str, delegate: str) -> dict[str, Any]:
        limits, spent, today = self.c.read("SpendVault", "limitsOf", _addr(owner), _addr(delegate))
        keys = ("totalBudget", "perChannelCap", "perDayCap", "expiry", "anyMiner", "anyModel")
        return {"limits": dict(zip(keys, limits)), "spent": spent, "spentToday": today}


class Hashlock(_Group):
    @staticmethod
    def new_secret() -> tuple[str, str]:
        """(preimage, hashlock). Keep the preimage private until you claim."""
        preimage = "0x" + secrets.token_hex(32)
        return preimage, enc.hashlock_of(preimage)

    def lock(self, *, token: str, amount: int, recipient: str, hashlock: str, timeout: int) -> tuple[Tx, str]:
        self.c.approve(token, self.c.address("HashlockEscrow"), amount)
        tx = self.c.write("HashlockEscrow", "lock", _addr(token), amount, _addr(recipient), bytes32(hashlock), timeout)
        return tx, self.c.event("HashlockEscrow", "Locked", tx.receipt)["id"]

    def claim(self, deal_id: str, preimage: str) -> Tx:
        return self.c.write("HashlockEscrow", "claim", bytes32(deal_id), bytes32(preimage))

    def refund(self, deal_id: str) -> Tx:
        return self.c.write("HashlockEscrow", "refund", bytes32(deal_id))

    def is_allowed(self, token: str) -> bool:
        return self.c.read("HashlockEscrow", "isAllowed", _addr(token))

    def get(self, deal_id: str) -> dict[str, Any]:
        keys = ("sender", "recipient", "token", "amount", "hashlock", "timeout", "state")
        d = dict(zip(keys, _plain(self.c.read("HashlockEscrow", "lockOf", bytes32(deal_id)))))
        return {**d, "state": DEAL_STATE[d["state"]]}


class Units(_Group):
    def create_reservation(self, *, model_hash: str, flops_per_hour: int, start: int, end: int, price_per_unit: int, bond_per_unit: int, units: int) -> tuple[Tx, int]:
        self.c.approve_token("ComputeUnits", bond_per_unit * units)
        tx = self.c.write("ComputeUnits", "createReservation", bytes32(model_hash), flops_per_hour, start, end, price_per_unit, bond_per_unit, units)
        return tx, self.c.event("ComputeUnits", "ReservationCreated", tx.receipt)["id"]

    def cancel_unsold(self, unit_id: int) -> Tx:
        return self.c.write("ComputeUnits", "cancelUnsold", unit_id)

    def buy(self, unit_id: int, units: int) -> Tx:
        self.c.approve_token("ComputeUnits", self.reservation(unit_id)["pricePerUnit"] * units)
        return self.c.write("ComputeUnits", "buy", unit_id, units)

    def redeem(self, unit_id: int, units: int, request_commitment: str) -> tuple[Tx, str]:
        tx = self.c.write("ComputeUnits", "redeem", unit_id, units, bytes32(request_commitment))
        return tx, self.c.event("ComputeUnits", "UnitsRedeemed", tx.receipt)["redemptionId"]

    def confirm_delivery(self, redemption_id: str, holder_sig: str = "0x") -> Tx:
        return self.c.write("ComputeUnits", "confirmDelivery", bytes32(redemption_id), enc.to_bytes(holder_sig))

    def sign_delivery(self, redemption_id: str) -> str:
        return enc.sign(enc.delivery_message(self.c.ctx("ComputeUnits"), redemption_id), self.c.account.key)

    def prove_delivery(self, redemption_id: str, session_id: str) -> Tx:
        """For the miner: names the finished session that served the redemption. It pays after that session's challenge window."""
        return self.c.write("ComputeUnits", "proveDelivery", bytes32(redemption_id), bytes32(session_id))

    def settle_delivery(self, redemption_id: str) -> Tx:
        """Pays the miner after the challenge window, or the holder price and bond when fraud was proven."""
        return self.c.write("ComputeUnits", "settleDelivery", bytes32(redemption_id))

    def claim_refund(self, redemption_id: str) -> Tx:
        """After the deadline without a delivery: price back to the holder, bond back to the miner. Anyone may call."""
        return self.c.write("ComputeUnits", "claimRefund", bytes32(redemption_id))

    def settle(self, unit_id: int) -> Tx:
        return self.c.write("ComputeUnits", "settleReservation", unit_id)

    def reservation(self, unit_id: int) -> dict[str, Any]:
        keys = ("miner", "modelHash", "flopsPerHour", "start", "end", "pricePerUnit", "bondPerUnit", "unitsTotal", "unitsSold")
        return dict(zip(keys, _plain(self.c.read("ComputeUnits", "reservationOf", unit_id))))

    def balance_of(self, owner: str, unit_id: int) -> int:
        return self.c.read("ComputeUnits", "balanceOf", _addr(owner), unit_id)


class InferClient:
    """Reads work without a key. `account` is a private key or an eth-account LocalAccount."""

    def __init__(self, *, rpc_url: str, deployment: Any, account: LocalAccount | str | None = None, evidence_url: str | None = None):
        c = self.contracts = Contracts(rpc_url=rpc_url, deployment=deployment, account=account)
        self.evidence_url = evidence_url
        self.token, self.registry, self.verifiers, self.sessions, self.channels = Token(c), Registry(c), Verifiers(c), Sessions(c), Channels(c)
        self.proofs, self.earnings, self.disputes, self.staking, self.rewards = Proofs(c), Earnings(c), Disputes(c), Staking(c), Rewards(c)
        self.spend_vault, self.hashlock, self.units = SpendVault(c), Hashlock(c), Units(c)
        self.proofs.evidence_url = evidence_url
