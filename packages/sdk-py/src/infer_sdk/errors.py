"""Errors raised by the client, and plain sentences for contract errors."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from functools import lru_cache
from importlib import resources
from typing import Any

from eth_abi import decode as abi_decode
from eth_utils import keccak


class InferError(Exception):
    def __init__(self, code: str, message: str, details: Any = None):
        super().__init__(message)
        self.code, self.details = code, details


class TurnRefused(InferError):
    """The miner's bookkeeping was wrong, so nothing was signed."""

    def __init__(self, problems: list[str]):
        super().__init__("turn_refused", "The turn was not accepted and nothing was signed: " + "; ".join(problems))
        self.problems = problems


class HttpStatusError(InferError):
    def __init__(self, status: int, code: str, message: str, body: Any):
        super().__init__(code, message, body)
        self.status, self.body = status, body


class ContractError(InferError):
    """A call or transaction the contract refused. `code` is the custom error name."""

    def __init__(self, name: str, message: str, args: tuple = ()):
        super().__init__(name, message, args)
        self.error_args = args


@lru_cache(maxsize=1)
def contract_abis() -> dict[str, list]:
    return json.loads((resources.files("infer_sdk") / "abis.json").read_text("utf-8"))


def _type(i: dict[str, Any]) -> str:
    return f"({','.join(_type(c) for c in i['components'])}){i['type'][5:]}" if i["type"].startswith("tuple") else i["type"]


@lru_cache(maxsize=1)
def _errors() -> dict[bytes, tuple[str, list[str]]]:
    out = {keccak(text="Error(string)")[:4]: ("Error", ["string"])}
    for abi in contract_abis().values():
        for e in abi:
            if e["type"] == "error":
                types = [_type(i) for i in e["inputs"]]
                out[keccak(text=f"{e['name']}({','.join(types)})")[:4]] = (e["name"], types)
    return out


def _t(x: int) -> str:
    whole, frac = divmod(x, 10**18)
    text = f"{frac:018d}"[:4].rstrip("0")
    return f"{whole}.{text}" if text else str(whole)


def _at(x: int) -> str:
    return datetime.fromtimestamp(x, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


_SENTENCES: dict[str, Any] = {
    "BadExpiry": "The expiry is in the past or too far in the future.",
    "ChallengeRunning": lambda a: f"The challenge period is still running until {_at(a[0])}.",
    "ConfirmWindowOpen": lambda a: f"The buyer can still confirm until {_at(a[0])}. Anyone can finalise after that.",
    "DelegateNotActive": "This session key is not active. It was revoked, has expired or was never set up.",
    "ERC20InsufficientAllowance": lambda a: f"The contract may move {_t(a[1])} tokens but needs {_t(a[2])}. Approve the amount first.",
    "ERC20InsufficientBalance": lambda a: f"The wallet holds {_t(a[1])} tokens but needs {_t(a[2])}.",
    "ExceedsDeposit": lambda a: f"The signed amount ({_t(a[0])}) is larger than the channel deposit ({_t(a[1])}).",
    "ExposureExceeded": "This miner already has as much open work as its stake covers. Try a smaller fee or another miner.",
    "InsufficientBalance": lambda a: f"The balance is {_t(a[0])} tokens but {_t(a[1])} are needed.",
    "InvalidSignature": "A signature is not valid for this action.",
    "MinerNotAllowed": "The spend limits do not allow this miner.",
    "ModelNotAllowed": "The spend limits do not allow this model.",
    "ModelNotServed": "This miner does not serve the model, or is not active.",
    "NewWorkIsPaused": "New work is paused right now. Refunds, closes and withdrawals still work.",
    "NotClaimableYet": "These rewards cannot be claimed yet. The review period is still running.",
    "NotReleasable": "The payment is still held for the challenge window or by a dispute.",
    "OverChannelCap": lambda a: f"The channel would hold {_t(a[0])} tokens, more than the limit of {_t(a[1])} per channel.",
    "OverDayCap": lambda a: f"This would bring spending today to {_t(a[0])} tokens. The daily limit is {_t(a[1])}.",
    "OverTotalBudget": lambda a: f"This would bring total spending to {_t(a[0])} tokens. The budget is {_t(a[1])}.",
    "StakeTooLow": lambda a: f"The stake would be {_t(a[0])} tokens. At least {_t(a[1])} are needed.",
    "SignerMustBeKey": "Channels need an ordinary wallet or session key. A contract wallet can delegate to a session key through the spend vault.",
    "StillLocked": lambda a: f"The stake is locked until {_at(a[0])}.",
    "WrongPreimage": "The secret does not match the hash lock.",
    "WrongStatus": "This step is not possible in the current state. Refresh and check the status.",
}


def decode_revert(data: str | bytes | None) -> ContractError:
    """Name, arguments and one plain sentence for revert data."""
    raw = bytes.fromhex(data[2:]) if isinstance(data, str) and re.fullmatch(r"0x(?:[0-9a-fA-F]{2})*", data) else data if isinstance(data, bytes) else b""
    known = _errors().get(raw[:4]) if len(raw) >= 4 else None
    if known is None:
        return ContractError("Unknown", f"The contract refused the call ({'0x' + raw[:4].hex() if raw else 'no reason given'}).")
    name, types = known
    try:
        args = abi_decode(types, raw[4:])
    except Exception:  # malformed data from a node must not hide the error itself
        args = ()
    if name == "Error" and args:
        return ContractError(name, str(args[0]), args)
    s = _SENTENCES.get(name)
    if callable(s) and args:
        return ContractError(name, s(args), args)
    words = re.sub(r"([a-z\d])([A-Z])", r"\1 \2", name).lower()
    return ContractError(name, s if isinstance(s, str) else f"{words[0].upper()}{words[1:]}.", args)
