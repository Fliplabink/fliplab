"""Environment of the miner node, validated at start."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Literal, Mapping
from urllib.parse import urlparse

from eth_account import Account
from eth_utils import is_address, is_checksum_address, is_checksum_formatted_address
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, field_validator, model_validator

from .models.registry import ModelSpec, parse_models
from .relay import endpoint

#: Robinhood Chain and our own chain; the two chains that exist on one computer only.
MAINNETS, LOCAL = (4663, 35470), (31337, 35472)
CONTRACTS = (
    "InferenceToken", "MinerRegistry", "VerifierRegistry", "ProofRegistry", "EvidenceStore", "EarningsVault", "AuditPool",
    "SessionEscrow", "ComputeChannel", "SpendVault", "DisputeManager", "ComputeUnits",
)


class ConfigError(Exception):
    pass


class Deployment(BaseModel):
    model_config = ConfigDict(extra="ignore")
    chainId: int
    startBlock: int
    contracts: dict[str, str]

    @field_validator("contracts")
    @classmethod
    def _complete(cls, v: dict[str, str]) -> dict[str, str]:
        missing = [n for n in CONTRACTS if len(v.get(n, "")) != 42]
        if missing:
            raise ValueError(f"deployment is missing {', '.join(missing)}")
        return v


def load_deployment(value: str) -> Deployment:
    """Inline JSON or a file path."""
    text = value if value.lstrip().startswith("{") else Path(value).read_text()
    return Deployment.model_validate(json.loads(text))


def _url(v: str, schemes: tuple[str, ...]) -> str:
    u = urlparse(v)
    if u.scheme not in schemes or not u.hostname:
        raise ValueError(f"must be a URL with {' or '.join(schemes)}")
    return v.rstrip("/")


class ChainSettings(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True, arbitrary_types_allowed=True)
    CHAIN_ID: int
    RPC_URL: str
    RPC_FALLBACK_URL: str | None = None
    DEPLOYMENTS_JSON: Deployment
    START_BLOCK: int | None = Field(default=None, ge=0)
    EVIDENCE_URL: str
    PORT: int = Field(default=0, ge=0, le=65535)
    HOST: str = "0.0.0.0"
    POLL_SECONDS: float = Field(default=5, gt=0, le=3600)

    @field_validator("RPC_URL", "RPC_FALLBACK_URL", "EVIDENCE_URL")
    @classmethod
    def _http(cls, v: str | None) -> str | None:
        return v and _url(v, ("http", "https"))

    @field_validator("DEPLOYMENTS_JSON", mode="before")
    @classmethod
    def _deployment(cls, v: Any) -> Any:
        return load_deployment(v) if isinstance(v, str) else v

    @model_validator(mode="after")
    def _same_chain(self):
        if self.DEPLOYMENTS_JSON.chainId != self.CHAIN_ID:
            raise ValueError(f"DEPLOYMENTS_JSON is for chain {self.DEPLOYMENTS_JSON.chainId}, CHAIN_ID is {self.CHAIN_ID}")
        return self

    @property
    def start_block(self) -> int:
        return self.DEPLOYMENTS_JSON.startBlock if self.START_BLOCK is None else self.START_BLOCK


def check_private_key(v: SecretStr) -> SecretStr:
    try:
        Account.from_key(v.get_secret_value())
    except Exception:
        raise ValueError("is not a valid private key") from None
    return v


class Settings(ChainSettings):
    #: The key that does the work and pays the network's fees.
    MINER_PRIVATE_KEY: SecretStr
    #: Address of the wallet that owns the stake and gets the earnings, when that is not the key above. Its own key is never needed.
    OWNER_WALLET: str | None = None
    MODELS: tuple[ModelSpec, ...]
    #: A server that passes customers' requests to this node, for a machine without a public address. See relay.py.
    RELAY_URL: str | None = None
    PUBLIC_ENDPOINT: str
    PRICE_INPUT_PER_M: int = Field(ge=0)
    PRICE_OUTPUT_PER_M: int = Field(ge=0)
    GATEWAY_URL: str | None = None
    MINER_STAKE: int | None = Field(default=None, ge=0)
    CAPACITY_GN: int = Field(default=0, ge=0)
    MINER_MODE: Literal["demo", "production"] = "production"
    DEMO_CHEAT: bool = False
    PORT: int = Field(default=8080, ge=0, le=65535)
    DATA_DIR: Path = Path("./data")
    ACCEPT_SESSIONS: Literal["all", "preferred", "off"] = "all"
    COSIGN_WAIT_SECONDS: int = Field(default=60, ge=0, le=600)
    CLOSE_MARGIN_SECONDS: int = Field(default=7200, ge=60)
    HEARTBEAT_SECONDS: int = Field(default=3600, ge=10)
    GATEWAY_HEARTBEAT_SECONDS: int = Field(default=30, ge=5)
    WITHDRAW_SECONDS: int = Field(default=600, ge=5)
    #: Default: 32 with a vLLM model, which works on them together, else 1.
    MAX_CONCURRENT_TURNS: int | None = Field(default=None, ge=1, le=64)
    #: Requests per minute and client address whose signature cannot be checked without reading the chain.
    UNKNOWN_REQUESTS_PER_MINUTE: int = Field(default=120, ge=1)
    MAX_BODY_BYTES: int = Field(default=8 * 1024 * 1024, ge=1024)
    #: Answer signed prompts of the network's auditor while no customer waits. Nothing is paid for them. See tasks.py.
    ANSWER_TASKS: bool = True
    VLLM_OPTIONS: dict[str, Any] = Field(default_factory=dict)
    VLLM_TOOL_PARSER: str | None = None
    #: Arguments of TransformersBackend, for example {"device": "mps", "max_context": 8192}.
    TRANSFORMERS_OPTIONS: dict[str, Any] = Field(default_factory=dict)

    @field_validator("MODELS", mode="before")
    @classmethod
    def _models(cls, v: Any) -> Any:
        return tuple(parse_models(v)) if isinstance(v, str) else v

    @field_validator("VLLM_OPTIONS", "TRANSFORMERS_OPTIONS", mode="before")
    @classmethod
    def _options(cls, v: Any) -> Any:
        return json.loads(v) if isinstance(v, str) else v

    @property
    def turns_at_once(self) -> int:
        return self.MAX_CONCURRENT_TURNS or (32 if any(m.runtime == "vllm" for m in self.MODELS) else 1)

    @model_validator(mode="before")
    @classmethod
    def _relay_endpoint(cls, data: Any) -> Any:
        """With a relay the public address follows from the miner's own address."""
        if isinstance(data, dict) and data.get("RELAY_URL") and not data.get("PUBLIC_ENDPOINT"):
            if data.get("OWNER_WALLET"):
                return {**data, "PUBLIC_ENDPOINT": str(data["RELAY_URL"]).rstrip("/")}  # completed by with_endpoint()
            key = data.get("MINER_PRIVATE_KEY")
            try:
                miner = Account.from_key(key.get_secret_value() if isinstance(key, SecretStr) else key).address
            except Exception:  # noqa: BLE001 - the field itself reports what is wrong with the key
                return data
            return {**data, "PUBLIC_ENDPOINT": endpoint(str(data["RELAY_URL"]).rstrip("/"), miner)}
        return data

    def with_endpoint(self, miner: str) -> Settings:
        """With an owner's wallet the miner's address is known only after a look at the chain."""
        if self.OWNER_WALLET and self.RELAY_URL and self.PUBLIC_ENDPOINT == self.RELAY_URL:
            return self.model_copy(update={"PUBLIC_ENDPOINT": endpoint(self.RELAY_URL, miner)})
        return self

    @field_validator("OWNER_WALLET")
    @classmethod
    def _wallet(cls, v: str | None) -> str | None:
        if v and (not v.startswith("0x") or not is_address(v) or (is_checksum_formatted_address(v) and not is_checksum_address(v))):
            raise ValueError("is not the address of a wallet, or it has a typing error")
        return v

    @field_validator("GATEWAY_URL", "PUBLIC_ENDPOINT", "RELAY_URL")
    @classmethod
    def _endpoints(cls, v: str | None) -> str | None:
        return v and _url(v, ("http", "https"))

    _key = field_validator("MINER_PRIVATE_KEY")(check_private_key)

    @model_validator(mode="after")
    def _rules(self):
        demo_models = [m.model_id for m in self.MODELS if m.runtime == "reference"]
        if self.CHAIN_ID in MAINNETS and (self.MINER_MODE == "demo" or self.DEMO_CHEAT):
            raise ValueError("demo mode and DEMO_CHEAT are refused on mainnet")
        if self.DEMO_CHEAT and self.MINER_MODE != "demo":
            raise ValueError("DEMO_CHEAT needs MINER_MODE=demo")
        if self.DEMO_CHEAT and "infer-ref-a" not in demo_models:
            raise ValueError("DEMO_CHEAT needs infer-ref-a in MODELS")
        if demo_models and self.MINER_MODE != "demo":
            raise ValueError(f"{', '.join(demo_models)} are demo models and need MINER_MODE=demo")
        if self.CHAIN_ID not in LOCAL and not self.PUBLIC_ENDPOINT.startswith("https://"):
            raise ValueError("PUBLIC_ENDPOINT must use https outside the local demo chain")
        if self.RELAY_URL and self.CHAIN_ID not in LOCAL and not self.RELAY_URL.startswith("https://"):
            raise ValueError("RELAY_URL must use https outside the local demo chain")
        if self.OWNER_WALLET and self.MINER_STAKE is not None:
            raise ValueError("MINER_STAKE cannot be used with OWNER_WALLET: the owner decides about the stake")
        if self.RELAY_URL and self.PORT == 0:
            raise ValueError("RELAY_URL needs a fixed PORT")
        if len(self.PUBLIC_ENDPOINT.encode()) > 200:
            raise ValueError("PUBLIC_ENDPOINT is longer than 200 bytes")
        return self


def load(cls: type[BaseModel], env: Mapping[str, str] | None = None) -> Any:
    """Reads the fields of `cls` from the environment. Error text names variables and never shows their values."""
    env = os.environ if env is None else env
    data = {k: env[k] for k in cls.model_fields if env.get(k, "") != ""}
    try:
        return cls.model_validate(data)
    except ValidationError as e:
        lines = [f"{'.'.join(str(p) for p in err['loc']) or 'settings'}: {err['msg']}" for err in e.errors(include_input=False, include_url=False)]
        raise ConfigError("Invalid environment:\n  " + "\n  ".join(lines)) from None
    except (OSError, ValueError) as e:
        raise ConfigError(f"Invalid environment: {e}") from None
