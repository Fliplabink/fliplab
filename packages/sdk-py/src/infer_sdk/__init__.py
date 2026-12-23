"""Python client for the inference compute network. Encodings live in infer_sdk.encoding."""

from .encoding import *  # noqa: F401,F403
from . import encoding  # noqa: F401
from .errors import ContractError, HttpStatusError, InferError, TurnRefused, decode_revert  # noqa: F401


def __getattr__(name: str):
    """The client needs web3, which is slow to import, so it loads on first use."""
    if name in ("InferClient", "load_deployment"):
        from . import client

        return getattr(client, name)
    if name in ("ChannelSession", "SessionFlow", "FileChannelStore", "MemoryChannelStore", "verify_turn", "wire_chat"):
        from . import session

        return getattr(session, name)
    raise AttributeError(f"module 'infer_sdk' has no attribute {name!r}")
